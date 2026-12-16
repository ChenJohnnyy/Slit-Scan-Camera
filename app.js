let stream = null;
let capturedSlices = [];
let isCapturing = false;
let captureInterval = null;
let captureStartTime = 0;

const SLICE_WIDTH = 4; // Default slit width in pixels
const MIN_SLICE_WIDTH = 1;
const MAX_SLICE_WIDTH = 100;

const CAPTURE_FPS = 60; // Default capture framerate
const MIN_CAPTURE_FPS = 1;
const MAX_CAPTURE_FPS = 120;

const MAX_CHUNK_WIDTH = 4096;
const MAX_PREVIEW_BITMAP_WIDTH = 16384;

let currentSliceWidth = SLICE_WIDTH;
let activeSliceWidth = SLICE_WIDTH;
let currentCaptureFPS = CAPTURE_FPS;
let activeCaptureFPS = CAPTURE_FPS;
let slitPosition = 0.5; // Normalized horizontal slit coordinate (0.00 - 1.00)
let playbackFPS = 60;

let captureVideoWidth = 0;
let captureVideoHeight = 0;
let fullResChunks = [];
let slicesPerChunk = 1024;

// Reusable offscreen capture canvas
const captureCanvas = document.createElement('canvas');
const captureCtx = captureCanvas.getContext('2d', { willReadFrequently: true });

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
const slitWidthInput = document.getElementById('slitWidthInput');
const captureFpsInput = document.getElementById('captureFpsInput');
const stepperButtons = Array.from(document.querySelectorAll('.stepper-btn'));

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

const themeSlide = document.getElementById('themeSlide');
const themeToggle = document.getElementById('themeToggle');
const themeLegends = Array.from(document.querySelectorAll('[data-theme-value]'));

/**
 * Apply and persist light/dark hardware theme matching the portfolio switch.
 */
function applyTheme(theme, persist = true) {
    const isDark = theme === 'dark';
    const next = isDark ? 'dark' : 'light';
    document.documentElement.setAttribute('data-theme', next);

    const themeMeta = document.querySelector('meta[name="theme-color"]');
    if (themeMeta) {
        themeMeta.setAttribute('content', isDark ? '#1A1A1D' : '#ECECEE');
    }

    if (themeSlide) {
        themeSlide.setAttribute('data-on', String(isDark));
    }
    if (themeToggle) {
        themeToggle.setAttribute('aria-checked', String(isDark));
    }

    if (persist) {
        try {
            localStorage.setItem('theme', next);
        } catch {
            // ignore storage errors in restricted contexts
        }
    }
}

function initializeTheme() {
    const isDark = document.documentElement.getAttribute('data-theme') === 'dark';
    applyTheme(isDark ? 'dark' : 'light', false);
}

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
        sliceCountEl.textContent = String(count).padStart(4, '0') + ' sl';
    }
    if (elapsedTimeEl) {
        elapsedTimeEl.textContent = formatElapsed(elapsedMs);
    }
    if (outputDimensionsEl) {
        outputDimensionsEl.textContent = `${outWidth} × ${outHeight} px`;
    }
    if (stripMetaEl) {
        stripMetaEl.textContent = count > 0
            ? `${outWidth} × ${outHeight} px · ${activeSliceWidth}px · ${activeCaptureFPS} fps`
            : 'drag or scroll to inspect';
    }
}

/**
 * Set normalized slit horizontal position (clamped 0% - 100%) and sync visuals.
 */
function setSlitPosition(percent) {
    const clamped = Math.max(0, Math.min(100, Math.round(percent)));
    slitPosition = clamped / 100;

    if (slitLine) {
        slitLine.style.left = `${clamped}%`;
        slitLine.style.transform = `translateX(-${clamped}%)`;
    }
    if (slitPositionInput && Number(slitPositionInput.value) !== clamped) {
        slitPositionInput.value = String(clamped);
    }
    if (slitPositionValue) {
        slitPositionValue.textContent = `${clamped}%`;
    }
}

function parseBoundedInt(raw, min, max) {
    const trimmed = String(raw ?? '').trim();
    if (!trimmed) return null;
    const parsed = Number(trimmed);
    if (!Number.isFinite(parsed)) return null;
    return Math.max(min, Math.min(max, Math.round(parsed)));
}

function syncStepperStates() {
    stepperButtons.forEach(btn => {
        const targetId = btn.dataset.stepTarget;
        const delta = Number(btn.dataset.step);
        if (isCapturing) {
            btn.disabled = true;
            return;
        }
        if (targetId === 'slitWidthInput') {
            btn.disabled =
                (delta < 0 && currentSliceWidth <= MIN_SLICE_WIDTH) ||
                (delta > 0 && currentSliceWidth >= MAX_SLICE_WIDTH);
        } else if (targetId === 'captureFpsInput') {
            btn.disabled =
                (delta < 0 && currentCaptureFPS <= MIN_CAPTURE_FPS) ||
                (delta > 0 && currentCaptureFPS >= MAX_CAPTURE_FPS);
        }
    });
}

/**
 * Update slit width in pixels (1 - 100) while respecting active capture lock.
 */
function setSlitWidth(widthPx, syncInput = true) {
    if (isCapturing) return;
    const clamped = Math.max(MIN_SLICE_WIDTH, Math.min(MAX_SLICE_WIDTH, Math.round(widthPx)));
    currentSliceWidth = clamped;
    if (syncInput && slitWidthInput) {
        slitWidthInput.value = String(clamped);
    }
    syncStepperStates();
}

/**
 * Update capture framerate in FPS (1 - 120) while respecting active capture lock.
 */
function setCaptureFPS(fps, syncInput = true) {
    if (isCapturing) return;
    const clamped = Math.max(MIN_CAPTURE_FPS, Math.min(MAX_CAPTURE_FPS, Math.round(fps)));
    currentCaptureFPS = clamped;
    if (syncInput && captureFpsInput) {
        captureFpsInput.value = String(clamped);
    }
    syncStepperStates();
}

function commitCaptureInputs() {
    if (slitWidthInput) {
        const parsedWidth = parseBoundedInt(slitWidthInput.value, MIN_SLICE_WIDTH, MAX_SLICE_WIDTH);
        setSlitWidth(parsedWidth !== null ? parsedWidth : currentSliceWidth, true);
    }
    if (captureFpsInput) {
        const parsedFps = parseBoundedInt(captureFpsInput.value, MIN_CAPTURE_FPS, MAX_CAPTURE_FPS);
        setCaptureFPS(parsedFps !== null ? parsedFps : currentCaptureFPS, true);
    }
}

function setCaptureParamsDisabled(disabled) {
    if (slitWidthInput) {
        slitWidthInput.disabled = disabled;
        const field = slitWidthInput.closest('.stepper-field');
        if (field) field.classList.toggle('is-disabled', disabled);
    }
    if (captureFpsInput) {
        captureFpsInput.disabled = disabled;
        const field = captureFpsInput.closest('.stepper-field');
        if (field) field.classList.toggle('is-disabled', disabled);
    }
    syncStepperStates();
}

/**
 * Map a MediaDevices error into a clear, user-friendly viewfinder prompt.
 */
function describeCameraError(error) {
    const name = error && error.name ? error.name : '';
    if (name === 'NotAllowedError' || name === 'PermissionDeniedError') {
        return {
            title: 'camera permission required',
            message: 'allow camera access in your browser settings, then press retry camera.'
        };
    }
    if (name === 'NotFoundError' || name === 'DevicesNotFoundError') {
        return {
            title: 'no camera found',
            message: 'connect or enable a camera device, then press retry camera.'
        };
    }
    if (name === 'NotReadableError' || name === 'TrackStartError') {
        return {
            title: 'camera in use',
            message: 'another application may be using your camera. close it and retry.'
        };
    }
    return {
        title: 'camera unavailable',
        message: 'unable to open video feed. verify permissions or https and try again.'
    };
}

/**
 * Enumerate available video input devices and start the default camera.
 */
async function getCameras() {
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
        setStatus('error', 'no signal');
        cameraSelect.innerHTML = '<option value="">camera api unavailable</option>';
        showCameraOverlay(
            'camera api unavailable',
            'use a modern browser over https or localhost to access camera feeds.',
            false
        );
        captureButton.disabled = true;
        return;
    }

    setStatus('init', 'init');
    showCameraOverlay('initializing camera', 'waiting for camera feed permission...', false);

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
            cameraSelect.innerHTML = '<option value="">no cameras found</option>';
            setStatus('error', 'no signal');
            showCameraOverlay(
                'no camera found',
                'no video input devices were detected. connect a camera and retry.',
                true
            );
            captureButton.disabled = true;
            return;
        }

        await startCamera();
    } catch (error) {
        console.error('Error getting cameras:', error);
        cameraSelect.innerHTML = '<option value="">no cameras found</option>';
        setStatus('error', 'no signal');
        captureButton.disabled = true;
        const info = describeCameraError(error);
        showCameraOverlay(info.title, info.message, true);
    }
}

function syncPreviewFrameSize() {
    if (!preview || !previewContainer) return;
    if (preview.videoWidth > 0 && preview.videoHeight > 0) {
        const aspectRatio = preview.videoWidth / preview.videoHeight;
        preview.style.aspectRatio = String(aspectRatio);
        const maxH = window.innerWidth <= 768 ? 220 : 360;
        // Constrain bezel max-width to match rendered height so slit hairline never overhangs
        previewContainer.style.maxWidth = Math.round(maxH * aspectRatio) + 'px';
        previewContainer.classList.add('has-stream');
        if (cameraResolutionEl) {
            cameraResolutionEl.textContent = `${preview.videoWidth} × ${preview.videoHeight}`;
        }
    }
}

/**
 * Start camera stream with the currently selected device.
 */
async function startCamera() {
    if (isCapturing) {
        stopCapturing();
    }

    setStatus('init', 'init');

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

        syncPreviewFrameSize();

        hideCameraOverlay();
        captureButton.disabled = false;
        clearButton.disabled = capturedSlices.length === 0;
        setStatus(capturedSlices.length > 0 ? 'captured' : 'ready', capturedSlices.length > 0 ? 'captured' : 'ready');
    } catch (error) {
        console.error('Error starting camera:', error);
        captureButton.disabled = true;
        setStatus('error', 'no signal');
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
    setStatus('error', 'no signal');
}

/**
 * Begin 60 FPS slit-scan slice recording.
 */
function startCapturing() {
    if (!stream || !preview.videoWidth || !preview.videoHeight) return;

    commitCaptureInputs();

    isCapturing = true;
    captureVideoWidth = preview.videoWidth;
    captureVideoHeight = preview.videoHeight;
    activeSliceWidth = Math.min(currentSliceWidth, captureVideoWidth);
    activeCaptureFPS = currentCaptureFPS;
    captureStartTime = performance.now();

    capturedSlices = [];
    fullResChunks = [];
    slicesPerChunk = Math.max(1, Math.floor(MAX_CHUNK_WIDTH / activeSliceWidth));

    const previewCtx = slicePreview.getContext('2d');
    if (previewCtx && slicePreview.width > 0 && slicePreview.height > 0) {
        previewCtx.clearRect(0, 0, slicePreview.width, slicePreview.height);
    }
    slicePreview.width = 0;
    slicePreview.height = 0;
    slicePreview.style.width = '';
    slicePreview.style.height = '';
    slicePreviewContainer.style.height = '';
    slicePreviewContainer.scrollLeft = 0;
    slicePreviewContainer.classList.remove('has-slices');

    captureButton.classList.add('recording');
    captureButton.setAttribute('aria-pressed', 'true');
    if (captureButtonLabel) {
        captureButtonLabel.textContent = 'stop capturing';
    }
    if (previewContainer) {
        previewContainer.classList.add('is-recording');
    }

    downloadButton.disabled = true;
    clearButton.disabled = true;
    setCaptureParamsDisabled(true);
    setStatus('scanning', 'scanning');
    updateTelemetry(0);

    const interval = 1000 / activeCaptureFPS;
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
        captureButtonLabel.textContent = 'start capturing';
    }
    if (previewContainer) {
        previewContainer.classList.remove('is-recording');
    }

    setCaptureParamsDisabled(false);

    const hasSlices = capturedSlices.length > 0;
    downloadButton.disabled = !hasSlices;
    clearButton.disabled = !hasSlices;

    if (hasSlices) {
        setStatus('captured', 'captured');
        updateTelemetry(elapsedMs);
    } else {
        setStatus(stream ? 'ready' : 'error', stream ? 'ready' : 'no signal');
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
    appendSliceToFullRes(imageData, capturedSlices.length - 1);
    updateSlicePreview();
    updateTelemetry(performance.now() - captureStartTime);
}

/**
 * Append a full-resolution slice into chunked offscreen backing canvases matching export pixels.
 */
function appendSliceToFullRes(imageData, sliceIndex) {
    const height = captureVideoHeight || imageData.height;
    const chunkIdx = Math.floor(sliceIndex / slicesPerChunk);
    const offsetInChunk = (sliceIndex % slicesPerChunk) * activeSliceWidth;
    const requiredWidth = offsetInChunk + activeSliceWidth;
    const maxChunkWidth = slicesPerChunk * activeSliceWidth;

    let chunk = fullResChunks[chunkIdx];
    if (!chunk) {
        const initialCapacity = Math.min(maxChunkWidth, Math.max(512, activeSliceWidth * 128));
        const canvas = document.createElement('canvas');
        canvas.width = Math.max(requiredWidth, initialCapacity);
        canvas.height = height;
        const ctx = canvas.getContext('2d');
        chunk = { canvas, ctx, usedWidth: 0 };
        fullResChunks[chunkIdx] = chunk;
    } else if (requiredWidth > chunk.canvas.width) {
        let nextCapacity = chunk.canvas.width * 2;
        while (nextCapacity < requiredWidth) {
            nextCapacity *= 2;
        }
        nextCapacity = Math.min(maxChunkWidth, nextCapacity);

        const snapshot = document.createElement('canvas');
        snapshot.width = chunk.usedWidth;
        snapshot.height = chunk.canvas.height;
        snapshot.getContext('2d').drawImage(chunk.canvas, 0, 0);

        chunk.canvas.width = nextCapacity;
        chunk.ctx.clearRect(0, 0, nextCapacity, height);
        chunk.ctx.drawImage(snapshot, 0, 0);
    }

    chunk.ctx.putImageData(imageData, offsetInChunk, 0);
    chunk.usedWidth = Math.max(chunk.usedWidth, requiredWidth);
}

/**
 * Draw captured slices into #slicePreview with uniform scaling true to the full-res export.
 */
function updateSlicePreview() {
    if (capturedSlices.length === 0) return;

    const originalHeight = captureVideoHeight || preview.videoHeight;
    if (!originalHeight) return;

    const exportWidth = capturedSlices.length * activeSliceWidth;
    const maxHeight = window.innerWidth <= 768 ? 160 : 300;
    const scale = Math.min(1, maxHeight / originalHeight);
    const displayHeight = Math.max(1, originalHeight * scale);
    const displayWidth = Math.max(1, exportWidth * scale);

    const rawDpr = Math.min(window.devicePixelRatio || 1, 2);
    const maxDprForWidth = MAX_PREVIEW_BITMAP_WIDTH / displayWidth;
    const effectiveDpr = Math.min(rawDpr, maxDprForWidth);

    const bitmapWidth = Math.max(1, Math.round(displayWidth * effectiveDpr));
    const bitmapHeight = Math.max(1, Math.round(displayHeight * effectiveDpr));

    if (slicePreview.width !== bitmapWidth || slicePreview.height !== bitmapHeight) {
        slicePreview.width = bitmapWidth;
        slicePreview.height = bitmapHeight;
    }
    slicePreview.style.width = `${displayWidth}px`;
    slicePreview.style.height = `${displayHeight}px`;

    const previewCtx = slicePreview.getContext('2d');
    previewCtx.clearRect(0, 0, bitmapWidth, bitmapHeight);
    previewCtx.imageSmoothingEnabled = true;
    previewCtx.imageSmoothingQuality = 'high';

    let srcXAccum = 0;
    for (let i = 0; i < fullResChunks.length; i++) {
        const chunk = fullResChunks[i];
        if (!chunk || chunk.usedWidth === 0) continue;

        const dstX = Math.round((srcXAccum / exportWidth) * bitmapWidth);
        srcXAccum += chunk.usedWidth;
        const dstEndX = Math.round((srcXAccum / exportWidth) * bitmapWidth);
        const dstW = Math.max(0, dstEndX - dstX);

        if (dstW > 0) {
            previewCtx.drawImage(
                chunk.canvas,
                0,
                0,
                chunk.usedWidth,
                originalHeight,
                dstX,
                0,
                dstW,
                bitmapHeight
            );
        }
    }

    slicePreviewContainer.style.height = '';
    slicePreviewContainer.classList.add('has-slices');
    slicePreviewContainer.scrollLeft = Math.max(0, Math.ceil(displayWidth) - slicePreviewContainer.clientWidth);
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
    fullResChunks = [];

    const previewCtx = slicePreview.getContext('2d');
    if (previewCtx && slicePreview.width > 0 && slicePreview.height > 0) {
        previewCtx.clearRect(0, 0, slicePreview.width, slicePreview.height);
    }
    slicePreview.width = 0;
    slicePreview.height = 0;
    slicePreview.style.width = '';
    slicePreview.style.height = '';
    slicePreviewContainer.style.height = '';
    slicePreviewContainer.scrollLeft = 0;
    slicePreviewContainer.classList.remove('has-slices');

    downloadButton.disabled = true;
    clearButton.disabled = true;
    updateTelemetry(0);
    setStatus(stream ? 'ready' : 'error', stream ? 'ready' : 'no signal');
}

function updatePlaybackFPS() {
    if (!playbackFPSSelect) return;
    const newFPS = parseInt(playbackFPSSelect.value, 10);
    if (newFPS >= 1 && newFPS <= 100) {
        playbackFPS = newFPS;
        updateSlicePreview();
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

if (themeToggle) {
    themeToggle.addEventListener('click', () => {
        const isDark = document.documentElement.getAttribute('data-theme') === 'dark';
        applyTheme(isDark ? 'light' : 'dark');
    });
}

themeLegends.forEach(legend => {
    legend.addEventListener('click', () => {
        const nextTheme = legend.dataset.themeValue;
        if (nextTheme === 'light' || nextTheme === 'dark') {
            applyTheme(nextTheme);
        }
    });
});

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
    let touchCandidate = false;
    let touchStartX = 0;
    let touchStartY = 0;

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
        if (event.pointerType === 'touch') {
            touchCandidate = true;
            touchStartX = event.clientX;
            touchStartY = event.clientY;
            return;
        }
        isScrubbingSlit = true;
        if (previewContainer.setPointerCapture) {
            previewContainer.setPointerCapture(event.pointerId);
        }
        updateSlitFromPointer(event.clientX);
    });

    previewContainer.addEventListener('pointermove', event => {
        if (event.pointerType === 'touch' && touchCandidate && !isScrubbingSlit) {
            const dx = event.clientX - touchStartX;
            const dy = event.clientY - touchStartY;
            if (Math.abs(dy) > 8 && Math.abs(dy) >= Math.abs(dx)) {
                touchCandidate = false;
                return;
            }
            if (Math.abs(dx) > 8 && Math.abs(dx) > Math.abs(dy)) {
                isScrubbingSlit = true;
                touchCandidate = false;
                if (previewContainer.setPointerCapture) {
                    previewContainer.setPointerCapture(event.pointerId);
                }
                updateSlitFromPointer(event.clientX);
            }
            return;
        }
        if (!isScrubbingSlit) return;
        updateSlitFromPointer(event.clientX);
    });

    const stopSlitScrub = event => {
        touchCandidate = false;
        if (!isScrubbingSlit) return;
        isScrubbingSlit = false;
        if (previewContainer.releasePointerCapture && previewContainer.hasPointerCapture(event.pointerId)) {
            previewContainer.releasePointerCapture(event.pointerId);
        }
    };

    previewContainer.addEventListener('pointerup', stopSlitScrub);
    previewContainer.addEventListener('pointercancel', stopSlitScrub);
}

// Editable slit width & capture FPS fields
if (slitWidthInput) {
    slitWidthInput.addEventListener('input', () => {
        const parsed = parseBoundedInt(slitWidthInput.value, MIN_SLICE_WIDTH, MAX_SLICE_WIDTH);
        if (parsed !== null) {
            setSlitWidth(parsed, false);
        }
    });
    slitWidthInput.addEventListener('change', commitCaptureInputs);
    slitWidthInput.addEventListener('blur', commitCaptureInputs);
    slitWidthInput.addEventListener('keydown', event => {
        if (event.key === 'Enter') {
            commitCaptureInputs();
            slitWidthInput.blur();
        }
    });
}

if (captureFpsInput) {
    captureFpsInput.addEventListener('input', () => {
        const parsed = parseBoundedInt(captureFpsInput.value, MIN_CAPTURE_FPS, MAX_CAPTURE_FPS);
        if (parsed !== null) {
            setCaptureFPS(parsed, false);
        }
    });
    captureFpsInput.addEventListener('change', commitCaptureInputs);
    captureFpsInput.addEventListener('blur', commitCaptureInputs);
    captureFpsInput.addEventListener('keydown', event => {
        if (event.key === 'Enter') {
            commitCaptureInputs();
            captureFpsInput.blur();
        }
    });
}

stepperButtons.forEach(btn => {
    btn.addEventListener('click', event => {
        if (isCapturing) return;
        commitCaptureInputs();
        const targetId = btn.dataset.stepTarget;
        const baseStep = Number(btn.dataset.step) || 0;
        const multiplier = event.shiftKey ? (targetId === 'captureFpsInput' ? 10 : 5) : 1;
        const delta = baseStep * multiplier;

        if (targetId === 'slitWidthInput') {
            setSlitWidth(currentSliceWidth + delta, true);
        } else if (targetId === 'captureFpsInput') {
            setCaptureFPS(currentCaptureFPS + delta, true);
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

// Keep viewfinder and preview strip synchronized across responsive viewport changes
window.addEventListener('resize', () => {
    syncPreviewFrameSize();
    if (capturedSlices.length > 0) {
        updateSlicePreview();
    }
});

// Initialize instrument state
initializeTheme();
setSlitPosition(50);
setSlitWidth(SLICE_WIDTH, true);
setCaptureFPS(CAPTURE_FPS, true);
updateTelemetry(0);
initializePlaybackFPS();
getCameras();
