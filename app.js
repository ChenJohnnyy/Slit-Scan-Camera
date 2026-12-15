let stream = null;
let capturedSlices = [];
let isCapturing = false;
let captureInterval = null;
let captureStartTime = 0;

const SLICE_WIDTH = 4; // Default slit width in pixels
const CAPTURE_FPS = 60; // Fixed capture framerate
let currentSliceWidth = SLICE_WIDTH;
let activeSliceWidth = SLICE_WIDTH;
let slitPosition = 0.5; // Normalized horizontal slit coordinate (0.10 - 0.90)
let playbackFPS = 60;

let captureVideoWidth = 0;
let captureVideoHeight = 0;
let previewRenderedHeight = 0;
let previewRenderedSlices = 0;

// Reusable offscreen canvases to avoid per-frame DOM allocations at 60 FPS
const captureCanvas = document.createElement('canvas');
const captureCtx = captureCanvas.getContext('2d', { willReadFrequently: true });

const sliceScratchCanvas = document.createElement('canvas');
const sliceScratchCtx = sliceScratchCanvas.getContext('2d');

const previewBufferCanvas = document.createElement('canvas');
const previewBufferCtx = previewBufferCanvas.getContext('2d');

// Primary DOM elements
const preview = document.getElementById('preview');
const previewContainer = document.getElementById('previewContainer');
const slicePreview = document.getElementById('slicePreview');
const slicePreviewContainer = document.getElementById('slicePreviewContainer');
const cameraSelect = document.getElementById('cameraSelect');
const captureButton = document.getElementById('captureButton');
const captureButtonLabel = captureButton.querySelector('.btn-label');
const downloadButton = document.getElementById('downloadButton');
const clearButton = document.getElementById('clearButton');
const playbackFPSSelect = document.getElementById('playbackFPS');

// Instrument UI elements
const slitLine = document.getElementById('slitLine');
const slitPositionInput = document.getElementById('slitPosition');
const slitPositionValue = document.getElementById('slitPositionValue');
const resetSlitButton = document.getElementById('resetSlitButton');
const widthButtons = Array.from(document.querySelectorAll('.width-btn'));

const statusLed = document.getElementById('statusLed');
const statusText = document.getElementById('statusText');
const sliceCountEl = document.getElementById('sliceCount');
const elapsedTimeEl = document.getElementById('elapsedTime');
const outputDimensionsEl = document.getElementById('outputDimensions');
const cameraResolutionEl = document.getElementById('cameraResolution');
const stripMetaEl = document.getElementById('stripMeta');

const cameraOverlay = document.getElementById('cameraOverlay');
const cameraOverlayTitle = document.getElementById('cameraOverlayTitle');
const cameraOverlayMessage = document.getElementById('cameraOverlayMessage');
const retryCameraButton = document.getElementById('retryCameraButton');

/**
 * Update the hardware status indicator LED and label.
 */
function setStatus(state, label) {
    if (statusLed) {
        statusLed.dataset.state = state;
    }
    if (statusText) {
        statusText.textContent = label;
    }
}

/**
 * Show or hide the non-blocking optical viewfinder status/error overlay.
 */
function showCameraOverlay(title, message, allowRetry = false) {
    if (!cameraOverlay) return;
    cameraOverlayTitle.textContent = title;
    cameraOverlayMessage.textContent = message;
    if (retryCameraButton) {
        retryCameraButton.hidden = !allowRetry;
    }
    cameraOverlay.hidden = false;
}

function hideCameraOverlay() {
    if (cameraOverlay) {
        cameraOverlay.hidden = true;
    }
}

/**
 * Format elapsed milliseconds as MM:SS.d for the instrument readout.
 */
function formatElapsed(ms) {
    const totalTenths = Math.max(0, Math.floor(ms / 100));
    const tenths = totalTenths % 10;
    const totalSeconds = Math.floor(totalTenths / 10);
    const seconds = totalSeconds % 60;
    const minutes = Math.floor(totalSeconds / 60);
    return (
        String(minutes).padStart(2, '0') +
        ':' +
        String(seconds).padStart(2, '0') +
        '.' +
        String(tenths)
    );
}

/**
 * Refresh live telemetry counters (slice count, elapsed time, export dimensions).
 */
function updateTelemetry(elapsedMs = 0) {
    const count = capturedSlices.length;
    const outWidth = count * activeSliceWidth;
    const outHeight = count > 0 ? (captureVideoHeight || preview.videoHeight || 0) : 0;

    if (sliceCountEl) {
        sliceCountEl.textContent = String(count).padStart(4, '0') + ' SL';
    }
    if (elapsedTimeEl) {
        elapsedTimeEl.textContent = formatElapsed(elapsedMs);
    }
    if (outputDimensionsEl) {
        outputDimensionsEl.textContent = `${outWidth} × ${outHeight} PX`;
    }
    if (stripMetaEl) {
        stripMetaEl.textContent = count > 0
            ? `${outWidth} × ${outHeight} PX · ${activeSliceWidth}PX SLIT`
            : 'DRAG OR SCROLL TO INSPECT';
    }
}

/**
 * Set normalized slit horizontal position (clamped 10% - 90%) and sync visuals.
 */
function setSlitPosition(percent) {
    const clamped = Math.max(10, Math.min(90, Math.round(percent)));
    slitPosition = clamped / 100;

    if (slitLine) {
        slitLine.style.left = `${clamped}%`;
    }
    if (slitPositionInput && Number(slitPositionInput.value) !== clamped) {
        slitPositionInput.value = String(clamped);
    }
    if (slitPositionValue) {
        slitPositionValue.textContent = `${clamped}%`;
    }
}

/**
 * Toggle slit-width selector buttons while respecting active capture lock.
 */
function setSlitWidth(widthPx) {
    if (isCapturing) return;
    currentSliceWidth = widthPx;
    widthButtons.forEach(btn => {
        const isSelected = Number(btn.dataset.width) === widthPx;
        btn.classList.toggle('is-active', isSelected);
        btn.setAttribute('aria-pressed', String(isSelected));
    });
}

function setWidthButtonsDisabled(disabled) {
    widthButtons.forEach(btn => {
        btn.disabled = disabled;
    });
}

/**
 * Map a MediaDevices error into a clear, user-friendly viewfinder prompt.
 */
function describeCameraError(error) {
    const name = error && error.name ? error.name : '';
    if (name === 'NotAllowedError' || name === 'PermissionDeniedError') {
        return {
            title: 'Camera Permission Required',
            message: 'Allow camera access in your browser settings, then press Retry Camera.'
        };
    }
    if (name === 'NotFoundError' || name === 'DevicesNotFoundError') {
        return {
            title: 'No Camera Found',
            message: 'Connect or enable a camera device, then press Retry Camera.'
        };
    }
    if (name === 'NotReadableError' || name === 'TrackStartError') {
        return {
            title: 'Camera In Use',
            message: 'Another application may be using your camera. Close it and retry.'
        };
    }
    return {
        title: 'Camera Unavailable',
        message: 'Unable to open video feed. Verify permissions or HTTPS and try again.'
    };
}

/**
 * Enumerate available video input devices and start the default camera.
 */
async function getCameras() {
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
        setStatus('error', 'NO SIGNAL');
        cameraSelect.innerHTML = '<option value="">Camera API unavailable</option>';
        showCameraOverlay(
            'Camera API Unavailable',
            'Use a modern browser over HTTPS or localhost to access camera feeds.',
            false
        );
        captureButton.disabled = true;
        return;
    }

    setStatus('init', 'INIT');
    showCameraOverlay('Initializing Camera', 'Waiting for camera feed permission...', false);

    try {
        // Request temporary stream first so device labels populate across desktop and mobile
        const tempStream = await navigator.mediaDevices.getUserMedia({ video: true });
        tempStream.getTracks().forEach(track => track.stop());

        const devices = await navigator.mediaDevices.enumerateDevices();
        const videoDevices = devices.filter(device => device.kind === 'videoinput');

        cameraSelect.innerHTML = '';

        const isMobile = /iPhone|iPad|iPod|Android/i.test(navigator.userAgent);

        if (isMobile) {
            const backCamera = videoDevices.find(device => {
                const label = device.label.toLowerCase();
                return label.includes('facing back') || label.includes('back') || label.includes('rear');
            });
            const frontCamera = videoDevices.find(device => {
                const label = device.label.toLowerCase();
                return label.includes('facing front') || label.includes('front');
            });

            if (backCamera) {
                const option = document.createElement('option');
                option.value = backCamera.deviceId;
                option.textContent = 'Back Camera';
                cameraSelect.appendChild(option);
            }

            if (frontCamera) {
                const option = document.createElement('option');
                option.value = frontCamera.deviceId;
                option.textContent = 'Front Camera';
                cameraSelect.appendChild(option);
            }

            // Fallback if mobile labels did not match standard front/back strings
            if (cameraSelect.options.length === 0 && videoDevices.length > 0) {
                videoDevices.forEach((device, index) => {
                    const option = document.createElement('option');
                    option.value = device.deviceId;
                    option.textContent = device.label || `Camera ${index + 1}`;
                    cameraSelect.appendChild(option);
                });
            }
        } else {
            videoDevices.forEach((device, index) => {
                const option = document.createElement('option');
                option.value = device.deviceId;
                option.textContent = device.label || `Camera ${index + 1}`;
                cameraSelect.appendChild(option);
            });
        }

        if (cameraSelect.options.length === 0) {
            cameraSelect.innerHTML = '<option value="">No cameras found</option>';
            setStatus('error', 'NO SIGNAL');
            showCameraOverlay(
                'No Camera Found',
                'No video input devices were detected. Connect a camera and retry.',
                true
            );
            captureButton.disabled = true;
            return;
        }

        await startCamera();
    } catch (error) {
        console.error('Error getting cameras:', error);
        cameraSelect.innerHTML = '<option value="">No cameras found</option>';
        setStatus('error', 'NO SIGNAL');
        captureButton.disabled = true;
        const info = describeCameraError(error);
        showCameraOverlay(info.title, info.message, true);
    }
}

/**
 * Start camera stream with the currently selected device.
 */
async function startCamera() {
    if (isCapturing) {
        stopCapturing();
    }

    setStatus('init', 'INIT');

    try {
        if (stream) {
            stream.getTracks().forEach(track => track.stop());
            stream = null;
        }

        const selectedDeviceId = cameraSelect.value;
        const constraints = {
            video: {
                deviceId: selectedDeviceId ? { exact: selectedDeviceId } : undefined,
                width: { ideal: 1920 },
                height: { ideal: 1080 },
                facingMode: selectedDeviceId ? undefined : 'user'
            }
        };

        try {
            stream = await navigator.mediaDevices.getUserMedia(constraints);
        } catch (constraintError) {
            // Fallback to default video constraint if exact deviceId is unavailable
            if (selectedDeviceId && constraintError && constraintError.name === 'OverconstrainedError') {
                stream = await navigator.mediaDevices.getUserMedia({
                    video: { width: { ideal: 1920 }, height: { ideal: 1080 } }
                });
            } else {
                throw constraintError;
            }
        }

        preview.srcObject = stream;

        await new Promise(resolve => {
            if (preview.readyState >= 1 && preview.videoWidth > 0) {
                resolve();
                return;
            }
            const onLoaded = () => {
                preview.removeEventListener('loadedmetadata', onLoaded);
                resolve();
            };
            preview.addEventListener('loadedmetadata', onLoaded);
        });

        await preview.play().catch(() => {});

        if (preview.videoWidth > 0 && preview.videoHeight > 0) {
            const aspectRatio = preview.videoWidth / preview.videoHeight;
            preview.style.aspectRatio = String(aspectRatio);
            if (previewContainer) {
                // Constrain bezel max-width to match rendered height so slit hairline never overhangs
                previewContainer.style.maxWidth = Math.round(360 * aspectRatio) + 'px';
                previewContainer.classList.add('has-stream');
            }
            if (cameraResolutionEl) {
                cameraResolutionEl.textContent = `${preview.videoWidth} × ${preview.videoHeight}`;
            }
        }

        hideCameraOverlay();
        captureButton.disabled = false;
        clearButton.disabled = capturedSlices.length === 0;
        setStatus(capturedSlices.length > 0 ? 'captured' : 'ready', capturedSlices.length > 0 ? 'CAPTURED' : 'READY');
    } catch (error) {
        console.error('Error starting camera:', error);
        captureButton.disabled = true;
        setStatus('error', 'NO SIGNAL');
        if (cameraResolutionEl) {
            cameraResolutionEl.textContent = '— × —';
        }
        const info = describeCameraError(error);
        showCameraOverlay(info.title, info.message, true);
    }
}

/**
 * Stop camera stream and reset active capture state.
 */
function stopCamera() {
    if (isCapturing) {
        stopCapturing();
    }
    if (stream) {
        stream.getTracks().forEach(track => track.stop());
        stream = null;
    }
    preview.srcObject = null;
    if (previewContainer) {
        previewContainer.style.maxWidth = '';
        previewContainer.classList.remove('has-stream');
    }
    if (cameraResolutionEl) {
        cameraResolutionEl.textContent = '— × —';
    }
    captureButton.disabled = true;
    downloadButton.disabled = capturedSlices.length === 0;
    clearButton.disabled = capturedSlices.length === 0;
    setStatus('error', 'NO SIGNAL');
}

/**
 * Begin 60 FPS slit-scan slice recording.
 */
function startCapturing() {
    if (!stream || !preview.videoWidth || !preview.videoHeight) return;

    isCapturing = true;
    captureVideoWidth = preview.videoWidth;
    captureVideoHeight = preview.videoHeight;
    activeSliceWidth = currentSliceWidth;
    captureStartTime = performance.now();

    capturedSlices = [];
    previewRenderedHeight = 0;
    previewRenderedSlices = 0;
    previewBufferCanvas.width = 0;
    previewBufferCanvas.height = 0;

    const previewCtx = slicePreview.getContext('2d');
    if (previewCtx && slicePreview.width > 0 && slicePreview.height > 0) {
        previewCtx.clearRect(0, 0, slicePreview.width, slicePreview.height);
    }
    slicePreview.width = 0;
    slicePreview.height = 0;
    slicePreviewContainer.style.height = '';
    slicePreviewContainer.scrollLeft = 0;
    slicePreviewContainer.classList.remove('has-slices');

    captureButton.classList.add('recording');
    captureButton.setAttribute('aria-pressed', 'true');
    if (captureButtonLabel) {
        captureButtonLabel.textContent = 'Stop Capturing';
    }
    if (previewContainer) {
        previewContainer.classList.add('is-recording');
    }

    downloadButton.disabled = true;
    clearButton.disabled = true;
    setWidthButtonsDisabled(true);
    setStatus('scanning', 'SCANNING');
    updateTelemetry(0);

    const interval = 1000 / CAPTURE_FPS;
    captureInterval = setInterval(captureSlice, interval);
}

/**
 * Stop recording and enable PNG export / strip clear actions.
 */
function stopCapturing() {
    const elapsedMs = captureStartTime > 0 ? performance.now() - captureStartTime : 0;
    isCapturing = false;

    if (captureInterval) {
        clearInterval(captureInterval);
        captureInterval = null;
    }

    captureButton.classList.remove('recording');
    captureButton.setAttribute('aria-pressed', 'false');
    if (captureButtonLabel) {
        captureButtonLabel.textContent = 'Start Capturing';
    }
    if (previewContainer) {
        previewContainer.classList.remove('is-recording');
    }

    setWidthButtonsDisabled(false);

    const hasSlices = capturedSlices.length > 0;
    downloadButton.disabled = !hasSlices;
    clearButton.disabled = !hasSlices;

    if (hasSlices) {
        setStatus('captured', 'CAPTURED');
        updateTelemetry(elapsedMs);
    } else {
        setStatus(stream ? 'ready' : 'error', stream ? 'READY' : 'NO SIGNAL');
        updateTelemetry(0);
    }
}

/**
 * Sample a vertical slice from the live video frame at the calibrated slit coordinate.
 */
function captureSlice() {
    if (!stream || !isCapturing || !preview.videoWidth || !preview.videoHeight) return;

    const width = captureVideoWidth || preview.videoWidth;
    const height = captureVideoHeight || preview.videoHeight;

    if (captureCanvas.width !== width || captureCanvas.height !== height) {
        captureCanvas.width = width;
        captureCanvas.height = height;
    }

    captureCtx.drawImage(preview, 0, 0, width, height);

    const maxSliceX = Math.max(0, width - activeSliceWidth);
    const sliceX = Math.max(0, Math.min(maxSliceX, Math.round(maxSliceX * slitPosition)));
    const imageData = captureCtx.getImageData(sliceX, 0, activeSliceWidth, height);

    capturedSlices.push(imageData);
    updateSlicePreview(true);
    updateTelemetry(performance.now() - captureStartTime);
}

/**
 * Grow the offscreen preview backing buffer cleanly when strip width exceeds capacity.
 */
function ensurePreviewBuffer(totalWidth, totalHeight) {
    if (previewBufferCanvas.height !== totalHeight || previewBufferCanvas.width === 0) {
        const nextCapacity = Math.max(1024, Math.pow(2, Math.ceil(Math.log2(Math.max(1, totalWidth)))));
        previewBufferCanvas.width = nextCapacity;
        previewBufferCanvas.height = totalHeight;
        previewRenderedHeight = totalHeight;
        previewRenderedSlices = 0;
        return false; // Needs full redraw
    }

    if (totalWidth > previewBufferCanvas.width) {
        let nextCapacity = previewBufferCanvas.width * 2;
        while (nextCapacity < totalWidth) {
            nextCapacity *= 2;
        }

        const snapshot = document.createElement('canvas');
        snapshot.width = previewBufferCanvas.width;
        snapshot.height = previewBufferCanvas.height;
        const snapshotCtx = snapshot.getContext('2d');
        snapshotCtx.drawImage(previewBufferCanvas, 0, 0);

        previewBufferCanvas.width = nextCapacity;
        previewBufferCtx.clearRect(0, 0, nextCapacity, totalHeight);
        previewBufferCtx.drawImage(snapshot, 0, 0);
    }

    return true;
}

/**
 * Draw captured slices 1:1 unstretched into #slicePreview.
 */
function updateSlicePreview(incremental = false) {
    if (capturedSlices.length === 0) return;

    const originalHeight = captureVideoHeight || preview.videoHeight;
    if (!originalHeight) return;

    const maxHeight = window.innerWidth <= 768 ? 220 : 300;
    const scale = Math.min(1, maxHeight / originalHeight);
    const totalHeight = Math.max(1, Math.round(originalHeight * scale));
    const totalWidth = capturedSlices.length * activeSliceWidth;

    if (sliceScratchCanvas.width !== activeSliceWidth || sliceScratchCanvas.height !== originalHeight) {
        sliceScratchCanvas.width = activeSliceWidth;
        sliceScratchCanvas.height = originalHeight;
    }

    const bufferPreserved = ensurePreviewBuffer(totalWidth, totalHeight);
    const canAppendOne =
        incremental &&
        bufferPreserved &&
        previewRenderedHeight === totalHeight &&
        previewRenderedSlices === capturedSlices.length - 1;

    if (canAppendOne) {
        const latestIndex = capturedSlices.length - 1;
        sliceScratchCtx.putImageData(capturedSlices[latestIndex], 0, 0);
        previewBufferCtx.drawImage(
            sliceScratchCanvas,
            latestIndex * activeSliceWidth,
            0,
            activeSliceWidth,
            totalHeight
        );
        previewRenderedSlices = capturedSlices.length;
    } else {
        previewBufferCtx.clearRect(0, 0, previewBufferCanvas.width, totalHeight);
        for (let i = 0; i < capturedSlices.length; i++) {
            sliceScratchCtx.putImageData(capturedSlices[i], 0, 0);
            previewBufferCtx.drawImage(
                sliceScratchCanvas,
                i * activeSliceWidth,
                0,
                activeSliceWidth,
                totalHeight
            );
        }
        previewRenderedHeight = totalHeight;
        previewRenderedSlices = capturedSlices.length;
    }

    if (slicePreview.width !== totalWidth || slicePreview.height !== totalHeight) {
        slicePreview.width = totalWidth;
        slicePreview.height = totalHeight;
        // Account for 2px top+bottom border so content height matches exact canvas height 1:1
        slicePreviewContainer.style.height = (totalHeight + 2) + 'px';
    }

    const previewCtx = slicePreview.getContext('2d');
    previewCtx.clearRect(0, 0, totalWidth, totalHeight);
    previewCtx.drawImage(
        previewBufferCanvas,
        0,
        0,
        totalWidth,
        totalHeight,
        0,
        0,
        totalWidth,
        totalHeight
    );

    slicePreviewContainer.classList.add('has-slices');
    slicePreviewContainer.scrollLeft = Math.max(0, totalWidth - slicePreviewContainer.clientWidth);
}

/**
 * Render and download the full-resolution slit-scan PNG image.
 */
async function downloadImage() {
    if (capturedSlices.length === 0) return;

    const canvas = document.createElement('canvas');
    const ctx = canvas.getContext('2d');

    const totalWidth = capturedSlices.length * activeSliceWidth;
    const totalHeight = captureVideoHeight || preview.videoHeight;

    canvas.width = totalWidth;
    canvas.height = totalHeight;

    capturedSlices.forEach((slice, index) => {
        const x = index * activeSliceWidth;
        ctx.putImageData(slice, x, 0);
    });

    const dataUrl = canvas.toDataURL('image/png');
    const filename = 'slit-scan-' + new Date().toISOString().replace(/[:.]/g, '-') + '.png';
    const isMobile = /iPhone|iPad|iPod|Android/i.test(navigator.userAgent);

    if (isMobile) {
        try {
            if (navigator.share) {
                const response = await fetch(dataUrl);
                const blob = await response.blob();
                const file = new File([blob], filename, { type: 'image/png' });

                await navigator.share({
                    files: [file],
                    title: 'Slit Scan Image',
                    text: 'Check out this slit scan image I created!'
                });
            } else {
                const link = document.createElement('a');
                link.href = dataUrl;
                link.download = filename;

                if (/iPhone|iPad|iPod/i.test(navigator.userAgent)) {
                    window.open(dataUrl, '_blank');
                } else {
                    link.click();
                }
            }
        } catch (error) {
            console.error('Error saving image:', error);
            const link = document.createElement('a');
            link.href = dataUrl;
            link.download = filename;
            link.click();
        }
    } else {
        const link = document.createElement('a');
        link.download = filename;
        link.href = dataUrl;
        link.click();
    }
}

/**
 * Clear all captured slices and reset the exposure strip canvas.
 */
function clearSlices() {
    if (isCapturing) {
        stopCapturing();
    }

    capturedSlices = [];
    previewRenderedHeight = 0;
    previewRenderedSlices = 0;
    previewBufferCanvas.width = 0;
    previewBufferCanvas.height = 0;

    const previewCtx = slicePreview.getContext('2d');
    if (previewCtx && slicePreview.width > 0 && slicePreview.height > 0) {
        previewCtx.clearRect(0, 0, slicePreview.width, slicePreview.height);
    }
    slicePreview.width = 0;
    slicePreview.height = 0;
    slicePreviewContainer.style.height = '';
    slicePreviewContainer.scrollLeft = 0;
    slicePreviewContainer.classList.remove('has-slices');

    downloadButton.disabled = true;
    clearButton.disabled = true;
    updateTelemetry(0);
    setStatus(stream ? 'ready' : 'error', stream ? 'READY' : 'NO SIGNAL');
}

function updatePlaybackFPS() {
    if (!playbackFPSSelect) return;
    const newFPS = parseInt(playbackFPSSelect.value, 10);
    if (newFPS >= 1 && newFPS <= 100) {
        playbackFPS = newFPS;
        updateSlicePreview(false);
    }
}

function initializePlaybackFPS() {
    if (!playbackFPSSelect) return;
    playbackFPSSelect.value = '60';
    playbackFPS = 60;
}

// Button & select listeners
captureButton.addEventListener('click', () => {
    if (isCapturing) {
        stopCapturing();
    } else {
        startCapturing();
    }
});

downloadButton.addEventListener('click', downloadImage);
clearButton.addEventListener('click', clearSlices);
cameraSelect.addEventListener('change', startCamera);

if (retryCameraButton) {
    retryCameraButton.addEventListener('click', getCameras);
}

if (playbackFPSSelect) {
    playbackFPSSelect.addEventListener('change', updatePlaybackFPS);
}

// Slit position range & reset controls
if (slitPositionInput) {
    slitPositionInput.addEventListener('input', event => {
        setSlitPosition(Number(event.target.value));
    });
}

if (resetSlitButton) {
    resetSlitButton.addEventListener('click', () => {
        setSlitPosition(50);
    });
}

// Direct pointer drag inside optical viewfinder to scrub slit position
if (previewContainer) {
    let isScrubbingSlit = false;

    const updateSlitFromPointer = clientX => {
        const rect = previewContainer.getBoundingClientRect();
        if (rect.width <= 0) return;
        const pct = ((clientX - rect.left) / rect.width) * 100;
        setSlitPosition(pct);
    };

    previewContainer.addEventListener('pointerdown', event => {
        if (cameraOverlay && !cameraOverlay.hidden && cameraOverlay.contains(event.target)) {
            return;
        }
        isScrubbingSlit = true;
        if (previewContainer.setPointerCapture) {
            previewContainer.setPointerCapture(event.pointerId);
        }
        updateSlitFromPointer(event.clientX);
    });

    previewContainer.addEventListener('pointermove', event => {
        if (!isScrubbingSlit) return;
        updateSlitFromPointer(event.clientX);
    });

    const stopSlitScrub = event => {
        if (!isScrubbingSlit) return;
        isScrubbingSlit = false;
        if (previewContainer.releasePointerCapture && previewContainer.hasPointerCapture(event.pointerId)) {
            previewContainer.releasePointerCapture(event.pointerId);
        }
    };

    previewContainer.addEventListener('pointerup', stopSlitScrub);
    previewContainer.addEventListener('pointercancel', stopSlitScrub);
}

// Slit width selector
widthButtons.forEach(btn => {
    btn.addEventListener('click', () => {
        const width = Number(btn.dataset.width);
        if (width > 0) {
            setSlitWidth(width);
        }
    });
});

// Drag-to-pan exposure strip when overflowing horizontally
if (slicePreviewContainer) {
    let isPanningStrip = false;
    let panStartX = 0;
    let panStartScroll = 0;

    slicePreviewContainer.addEventListener('pointerdown', event => {
        if (!slicePreviewContainer.classList.contains('has-slices')) return;
        if (slicePreviewContainer.scrollWidth <= slicePreviewContainer.clientWidth) return;
        isPanningStrip = true;
        panStartX = event.clientX;
        panStartScroll = slicePreviewContainer.scrollLeft;
        slicePreviewContainer.classList.add('is-dragging');
        if (slicePreviewContainer.setPointerCapture) {
            slicePreviewContainer.setPointerCapture(event.pointerId);
        }
    });

    slicePreviewContainer.addEventListener('pointermove', event => {
        if (!isPanningStrip) return;
        const deltaX = event.clientX - panStartX;
        slicePreviewContainer.scrollLeft = panStartScroll - deltaX;
    });

    const endStripPan = event => {
        if (!isPanningStrip) return;
        isPanningStrip = false;
        slicePreviewContainer.classList.remove('is-dragging');
        if (slicePreviewContainer.releasePointerCapture && slicePreviewContainer.hasPointerCapture(event.pointerId)) {
            slicePreviewContainer.releasePointerCapture(event.pointerId);
        }
    };

    slicePreviewContainer.addEventListener('pointerup', endStripPan);
    slicePreviewContainer.addEventListener('pointercancel', endStripPan);
}

// Spacebar shutter shortcut
document.addEventListener('keydown', event => {
    if (event.code !== 'Space' || event.repeat) return;

    const target = event.target;
    if (target) {
        const tag = target.tagName;
        if (tag === 'SELECT' || tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'BUTTON' || target.isContentEditable) {
            return;
        }
    }

    if (!captureButton.disabled) {
        event.preventDefault();
        if (isCapturing) {
            stopCapturing();
        } else {
            startCapturing();
        }
    }
});

// Keep preview strip height synchronized across responsive viewport changes
window.addEventListener('resize', () => {
    if (capturedSlices.length > 0) {
        updateSlicePreview(false);
    }
});

// Initialize instrument state
setSlitPosition(50);
setSlitWidth(SLICE_WIDTH);
updateTelemetry(0);
initializePlaybackFPS();
getCameras();
