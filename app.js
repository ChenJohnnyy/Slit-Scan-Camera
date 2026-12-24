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
const MAX_PREVIEW_BITMAP_AREA = 16777216; // iOS Safari draws nothing past this

let currentSliceWidth = SLICE_WIDTH;
let activeSliceWidth = SLICE_WIDTH;
let currentCaptureFPS = CAPTURE_FPS;
let activeCaptureFPS = CAPTURE_FPS;
let slitPosition = 0.5; // Normalized horizontal slit coordinate (0.00 - 1.00)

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

// Instrument UI elements
const slitLine = document.getElementById('slitLine');
const slitPositionInput = document.getElementById('slitPosition');
const slitPositionValue = document.getElementById('slitPositionValue');
const resetSlitButton = document.getElementById('resetSlitButton');
const slitWidthInput = document.getElementById('slitWidthInput');
const captureFpsInput = document.getElementById('captureFpsInput');
const wheels = Array.from(document.querySelectorAll('.wheel'));

const lcd = document.getElementById('lcd');
const lcdIconPaths = Array.from(document.querySelectorAll('.lcd__icon path'));
const statusText = document.getElementById('statusText');
const sliceCountEl = document.getElementById('sliceCount');
const elapsedTimeEl = document.getElementById('elapsedTime');
const cameraResolutionEl = document.getElementById('cameraResolution');
const stripMetaEl = document.getElementById('stripMeta');
const expandButton = document.getElementById('expandButton');
const viewer = document.getElementById('viewer');
const viewerStage = document.getElementById('viewerStage');
const viewerImage = document.getElementById('viewerImage');
const viewerMeta = document.getElementById('viewerMeta');
const viewerZoom = document.getElementById('viewerZoom');

const cameraOverlay = document.getElementById('cameraOverlay');
const cameraOverlayTitle = document.getElementById('cameraOverlayTitle');
const cameraOverlayMessage = document.getElementById('cameraOverlayMessage');
const retryCameraButton = document.getElementById('retryCameraButton');

const themeSlide = document.getElementById('themeSlide');
const themeToggle = document.getElementById('themeToggle');
const themeLegends = Array.from(document.querySelectorAll('[data-theme-value]'));

/**
 * Apply and persist the light or dark theme.
 */
function applyTheme(theme, persist = true) {
    const root = document.documentElement;
    const isDark = theme === 'dark';
    const next = isDark ? 'dark' : 'light';
    const changed = (root.getAttribute('data-theme') === 'dark') !== isDark;

    const tabFrom = getComputedStyle(themeToggle.querySelector('.theme-slide__tab')).transform;

    themeSlide.setAttribute('data-on', String(isDark));
    themeToggle.setAttribute('aria-checked', String(isDark));

    const themeMeta = document.querySelector('meta[name="theme-color"]');
    if (themeMeta) {
        themeMeta.setAttribute('content', isDark ? '#1A1A1D' : '#ECECEE');
    }

    if (persist) {
        try {
            localStorage.setItem('theme', next);
        } catch {
            // ignore storage errors in restricted contexts
        }
    }

    const swap = () => {
        // Colours land at once, so none are still easing when the sweep uncovers them
        root.classList.add('theme-swapping');
        root.setAttribute('data-theme', next);
        void root.offsetWidth;
        root.classList.remove('theme-swapping');
    };
    const still = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    if (!changed) return;
    endSweep();
    // A scan needs every frame it can get, so it never shares them with the sweep
    if (!persist || still || isCapturing) {
        swap();
        return;
    }
    sweepTheme(isDark, tabFrom, swap);
}

/**
 * The portfolio's theme change: a pool of light swings in from the top right
 * for light, and back out the same way for dark. A copy of the page in the old
 * theme lies over the live one and is masked away by the pool. Being a copy and
 * not a snapshot, its shutter glides along with the live one underneath.
 */
let endSweep = () => {};

function sweepTheme(toDark, tabFrom, swap) {
    const stage = document.getElementById('main');
    const w = window.innerWidth;
    const h = window.innerHeight;
    const radius = Math.max(Math.hypot(w, h) * 0.92, 1380);
    const rest = { x: w * 0.48, y: h * 0.5 };
    const away = { x: w + radius * 0.85, y: -radius * 0.55 };

    const overlay = document.createElement('div');
    overlay.className = 'theme-transition-overlay';
    overlay.setAttribute('aria-hidden', 'true');
    overlay.setAttribute('data-theme', toDark ? 'light' : 'dark');
    overlay.inert = true;

    // The ids stay, as the styles use them. The copy comes after the live page,
    // so looking one up still finds the live element.
    const copy = stage.cloneNode(true);
    copy.style.marginTop = `-${window.scrollY}px`;

    // What cloning leaves behind: typed values, the strip and the live picture
    const fields = copy.querySelectorAll('input, select');
    stage.querySelectorAll('input, select').forEach((field, i) => {
        fields[i].value = field.value;
    });
    const strip = copy.querySelector('#slicePreview');
    if (slicePreview.width && slicePreview.height) {
        strip.getContext('2d').drawImage(slicePreview, 0, 0);
    }
    const picture = document.createElement('canvas');
    picture.id = 'preview';
    const scale = Math.min(1, preview.clientWidth * window.devicePixelRatio / (preview.videoWidth || 1));
    picture.width = Math.max(1, Math.round(preview.videoWidth * scale));
    picture.height = Math.max(1, Math.round(preview.videoHeight * scale));
    const pictureContext = picture.getContext('2d');
    const drawPicture = () => {
        if (preview.readyState >= 2) {
            pictureContext.drawImage(preview, 0, 0, picture.width, picture.height);
        }
    };
    drawPicture();
    copy.querySelector('#preview').replaceWith(picture);

    // Both shutters leave from where the live one is now, even mid-drag
    const tab = copy.querySelector('.theme-slide__tab');
    tab.style.transform = tabFrom;

    const setMask = p => {
        const u = toDark ? 1 - Math.pow(p, 2.2) : 1 - Math.pow(1 - p, 2.6);
        const sag = 150 * Math.sin(u * Math.PI * 0.85);
        const x = away.x + (rest.x - away.x) * u;
        const y = away.y + (rest.y - away.y) * u + sag;
        // Leaving light, the copy is lit inside the pool; arriving, it is cut away there
        const [inside, outside] = toDark ? ['#000', 'transparent'] : ['transparent', '#000'];
        const mask = `radial-gradient(circle ${radius.toFixed(1)}px at ${x.toFixed(1)}px ${y.toFixed(1)}px, ${inside} 74%, ${outside} 90%)`;
        overlay.style.webkitMaskImage = mask;
        overlay.style.maskImage = mask;
    };
    setMask(0);

    overlay.appendChild(copy);
    document.body.appendChild(overlay);
    copy.querySelector('#slicePreviewContainer').scrollLeft = slicePreviewContainer.scrollLeft;
    void tab.offsetWidth;
    tab.style.transform = '';

    swap();

    const duration = toDark ? 880 : 1600;
    const start = performance.now();
    let frame = 0;
    const step = now => {
        const p = Math.min(Math.max((now - start) / duration, 0), 1);
        if (p === 1) {
            endSweep();
            return;
        }
        drawPicture();
        setMask(p);
        frame = requestAnimationFrame(step);
    };
    frame = requestAnimationFrame(step);

    endSweep = () => {
        cancelAnimationFrame(frame);
        overlay.remove();
        endSweep = () => {};
    };
}

function initializeTheme() {
    const isDark = document.documentElement.getAttribute('data-theme') === 'dark';
    applyTheme(isDark ? 'dark' : 'light', false);
}

// 13 x 13 dot-matrix icons, the same size and pitch as the portfolio's LCD
const LCD_ICONS = {
    init: [
        '..#########..',
        '...#.....#...',
        '...#.....#...',
        '...#.###.#...',
        '....#.#.#....',
        '.....#.#.....',
        '......#......',
        '.....#.#.....',
        '....#...#....',
        '...#..#..#...',
        '...#.###.#...',
        '...#######...',
        '..#########..'
    ],
    ready: [
        '.............',
        '....#####....',
        '...##...##...',
        '#############',
        '#...........#',
        '#....###..#.#',
        '#...#...#...#',
        '#...#.#.#...#',
        '#...#...#...#',
        '#....###....#',
        '#...........#',
        '#############',
        '.............'
    ],
    scanning: [
        '......#......',
        '......#......',
        '#.#.#.#......',
        '#.#.#.#..###.',
        '#.#.#.#.#####',
        '#.#.#.#.#####',
        '#.#.#.#.#####',
        '#.#.#.#..###.',
        '#.#.#.#......',
        '#.#.#.#.#####',
        '#.#.#.#.#####',
        '......#......',
        '......#......'
    ],
    captured: [
        '.............',
        '#############',
        '#...........#',
        '#........##.#',
        '#........##.#',
        '#...#.......#',
        '#..###...#..#',
        '#.#####.###.#',
        '#.#########.#',
        '#.#########.#',
        '#...........#',
        '#############',
        '.............'
    ],
    error: [
        '.............',
        '#############',
        '#...........#',
        '#..#.....#..#',
        '#...#...#...#',
        '#....#.#....#',
        '#.....#.....#',
        '#....#.#....#',
        '#...#...#...#',
        '#..#.....#..#',
        '#...........#',
        '#############',
        '.............'
    ]
};

function lcdIconPath(grid) {
    return grid.map((row, y) =>
        Array.from(row.matchAll(/#+/g), run => `M${run.index} ${y}h${run[0].length}v1h-${run[0].length}Z`).join('')
    ).join('');
}

let lcdRefreshTimer = null;

/**
 * Show a state on the LCD, with the brief fade of liquid crystal refreshing.
 */
function setStatus(state, label) {
    const show = () => {
        lcd.dataset.state = state;
        lcd.classList.remove('is-updating');
        lcdIconPaths.forEach(path => path.setAttribute('d', lcdIconPath(LCD_ICONS[state])));
        statusText.textContent = label;
    };
    clearTimeout(lcdRefreshTimer);
    if (statusText.textContent === label && lcdIconPaths[0].hasAttribute('d')) {
        show();
        return;
    }
    lcd.classList.add('is-updating');
    lcdRefreshTimer = setTimeout(show, 90);
}

/**
 * The speaker grille: a centre hole and five rings, 91 in all.
 */
function drawGrille() {
    const rings = 5;
    const dot = 0.22;
    const extent = rings + dot + 0.08;
    const holes = [[0, 0]];
    for (let ring = 1; ring <= rings; ring++) {
        for (let i = 0; i < 6 * ring; i++) {
            const angle = (2 * Math.PI * i) / (6 * ring);
            holes.push([ring * Math.cos(angle), ring * Math.sin(angle)]);
        }
    }
    const grille = document.getElementById('grille');
    grille.setAttribute('viewBox', `${-extent} ${-extent} ${extent * 2} ${extent * 2}`);
    grille.innerHTML = holes.map(([x, y]) =>
        `<g><circle cx="${x.toFixed(3)}" cy="${(y + 0.036).toFixed(3)}" r="${dot + 0.014}"/>` +
        `<circle cx="${x.toFixed(3)}" cy="${(y - 0.022).toFixed(3)}" r="${dot + 0.012}"/>` +
        `<circle cx="${x.toFixed(3)}" cy="${y.toFixed(3)}" r="${dot}"/></g>`
    ).join('');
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
    if (stripMetaEl) {
        stripMetaEl.textContent = count > 0
            ? `${outWidth} × ${outHeight}`
            : 'empty';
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
        const field = slitWidthInput.closest('.wheel');
        if (field) field.classList.toggle('is-disabled', disabled);
    }
    if (captureFpsInput) {
        captureFpsInput.disabled = disabled;
        const field = captureFpsInput.closest('.wheel');
        if (field) field.classList.toggle('is-disabled', disabled);
    }
}

/**
 * Map a MediaDevices error into a clear, user-friendly viewfinder prompt.
 */
function describeCameraError(error) {
    const name = error && error.name ? error.name : '';
    if (name === 'NotAllowedError' || name === 'PermissionDeniedError') {
        return {
            title: 'Camera permission required',
            message: 'Allow camera access in your browser settings, then try again.'
        };
    }
    if (name === 'NotFoundError' || name === 'DevicesNotFoundError') {
        return {
            title: 'No camera found',
            message: 'Connect or enable a camera, then try again.'
        };
    }
    if (name === 'NotReadableError' || name === 'TrackStartError') {
        return {
            title: 'Camera in use',
            message: 'Another app may be using your camera. Close it, then try again.'
        };
    }
    return {
        title: 'Camera unavailable',
        message: 'The video feed would not open. Check camera permission and that the page is on https, then try again.'
    };
}

/**
 * Enumerate available video input devices and start the default camera.
 */
async function getCameras() {
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
        setStatus('error', 'No signal');
        cameraSelect.innerHTML = '<option value="">camera api unavailable</option>';
        showCameraOverlay(
            'Camera not available',
            'Use a modern browser over https or localhost to access camera feeds.',
            false
        );
        captureButton.disabled = true;
        return;
    }

    setStatus('init', 'Starting');
    showCameraOverlay('Starting camera', 'Allow camera access when your browser asks.', false);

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
            setStatus('error', 'No signal');
            showCameraOverlay(
                'No camera found',
                'No video input devices were detected. Connect a camera, then try again.',
                true
            );
            captureButton.disabled = true;
            return;
        }

        await startCamera();
    } catch (error) {
        console.error('Error getting cameras:', error);
        cameraSelect.innerHTML = '<option value="">no cameras found</option>';
        setStatus('error', 'No signal');
        captureButton.disabled = true;
        const info = describeCameraError(error);
        showCameraOverlay(info.title, info.message, true);
    }
}

function syncPreviewFrameSize() {
    if (!preview || !previewContainer) return;
    if (preview.videoWidth > 0 && preview.videoHeight > 0) {
        // CSS fits this ratio inside the glass, so the slit line always spans the real frame
        previewContainer.style.setProperty('--frame-ratio', String(preview.videoWidth / preview.videoHeight));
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

    setStatus('init', 'Starting');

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
        setStatus(capturedSlices.length > 0 ? 'captured' : 'ready', capturedSlices.length > 0 ? 'Captured' : 'Ready');
    } catch (error) {
        console.error('Error starting camera:', error);
        captureButton.disabled = true;
        setStatus('error', 'No signal');
        if (cameraResolutionEl) {
            cameraResolutionEl.textContent = 'no camera';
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
        previewContainer.classList.remove('has-stream');
    }
    if (cameraResolutionEl) {
        cameraResolutionEl.textContent = 'no camera';
    }
    captureButton.disabled = true;
    downloadButton.disabled = capturedSlices.length === 0;
    clearButton.disabled = capturedSlices.length === 0;
    setStatus('error', 'No signal');
}

/**
 * Begin 60 FPS slit-scan slice recording.
 */
function startCapturing() {
    if (!stream || !preview.videoWidth || !preview.videoHeight) return;

    commitCaptureInputs();

    endSweep();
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
    slicePreviewContainer.scrollLeft = 0;
    slicePreviewContainer.classList.remove('has-slices');

    captureButton.classList.add('recording');
    if (captureButtonLabel) {
        captureButtonLabel.textContent = 'stop';
    }
    if (previewContainer) {
        previewContainer.classList.add('is-recording');
    }

    downloadButton.disabled = true;
    clearButton.disabled = true;
    setViewable(false);
    setCaptureParamsDisabled(true);
    setStatus('scanning', 'Scanning');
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
    if (captureButtonLabel) {
        captureButtonLabel.textContent = 'scan';
    }
    if (previewContainer) {
        previewContainer.classList.remove('is-recording');
    }

    setCaptureParamsDisabled(false);

    const hasSlices = capturedSlices.length > 0;
    downloadButton.disabled = !hasSlices;
    clearButton.disabled = !hasSlices;
    setViewable(hasSlices);

    if (hasSlices) {
        setStatus('captured', 'Captured');
        updateTelemetry(elapsedMs);
    } else {
        setStatus(stream ? 'ready' : 'error', stream ? 'Ready' : 'No signal');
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
 * Draw the whole scan into a canvas shown at the given CSS size.
 */
function drawScan(canvas, displayWidth, displayHeight) {
    const exportWidth = capturedSlices.length * activeSliceWidth;
    const exportHeight = captureVideoHeight || preview.videoHeight;
    const density = Math.min(
        window.devicePixelRatio || 1,
        2,
        MAX_PREVIEW_BITMAP_WIDTH / displayWidth,
        Math.sqrt(MAX_PREVIEW_BITMAP_AREA / (displayWidth * displayHeight))
    );
    const bitmapWidth = Math.max(1, Math.round(displayWidth * density));
    const bitmapHeight = Math.max(1, Math.round(displayHeight * density));

    if (canvas.width !== bitmapWidth || canvas.height !== bitmapHeight) {
        canvas.width = bitmapWidth;
        canvas.height = bitmapHeight;
    }
    canvas.style.width = `${displayWidth}px`;
    canvas.style.height = `${displayHeight}px`;

    const ctx = canvas.getContext('2d');
    ctx.clearRect(0, 0, bitmapWidth, bitmapHeight);
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';

    let srcX = 0;
    fullResChunks.forEach(chunk => {
        const dstX = Math.round((srcX / exportWidth) * bitmapWidth);
        srcX += chunk.usedWidth;
        const dstW = Math.round((srcX / exportWidth) * bitmapWidth) - dstX;
        if (dstW > 0) {
            ctx.drawImage(chunk.canvas, 0, 0, chunk.usedWidth, exportHeight, dstX, 0, dstW, bitmapHeight);
        }
    });
}

/**
 * Draw captured slices into #slicePreview with uniform scaling true to the full-res export.
 */
function updateSlicePreview() {
    if (capturedSlices.length === 0) return;

    const originalHeight = captureVideoHeight || preview.videoHeight;
    if (!originalHeight) return;

    const exportWidth = capturedSlices.length * activeSliceWidth;
    const maxHeight = slicePreviewContainer.clientHeight;
    if (!maxHeight) return;
    const scale = Math.min(1, maxHeight / originalHeight);
    const displayHeight = Math.max(1, originalHeight * scale);
    const displayWidth = Math.max(1, exportWidth * scale);

    drawScan(slicePreview, displayWidth, displayHeight);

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
    slicePreviewContainer.scrollLeft = 0;
    slicePreviewContainer.classList.remove('has-slices');

    downloadButton.disabled = true;
    clearButton.disabled = true;
    setViewable(false);
    updateTelemetry(0);
    setStatus(stream ? 'ready' : 'error', stream ? 'Ready' : 'No signal');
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

// The theme shutter: click it, drag it to either end, or use the arrow keys
{
    const tab = themeToggle.querySelector('.theme-slide__tab');
    const isDark = () => themeToggle.getAttribute('aria-checked') === 'true';
    let startY = 0;
    let travel = 0;
    let dragging = false;
    let moved = false;

    const release = () => {
        dragging = false;
        themeSlide.classList.remove('is-dragging');
        tab.style.removeProperty('--drag');
    };

    themeToggle.addEventListener('pointerdown', event => {
        const style = getComputedStyle(themeToggle);
        travel = themeToggle.clientHeight - parseFloat(style.paddingTop) - parseFloat(style.paddingBottom) - tab.offsetHeight;
        startY = event.clientY;
        dragging = true;
        moved = false;
        themeToggle.setPointerCapture(event.pointerId);
    });

    themeToggle.addEventListener('pointermove', event => {
        if (!dragging) return;
        const dy = event.clientY - startY;
        if (Math.abs(dy) > 3) moved = true;
        if (!moved) return;
        themeSlide.classList.add('is-dragging');
        const from = isDark() ? travel : 0;
        tab.style.setProperty('--drag', `${Math.min(Math.max(from + dy, 0), travel) - from}px`);
    });

    themeToggle.addEventListener('pointerup', event => {
        if (!dragging) return;
        const dark = (isDark() ? travel : 0) + event.clientY - startY > travel / 2;
        release();
        if (moved && dark !== isDark()) applyTheme(dark ? 'dark' : 'light');
    });

    themeToggle.addEventListener('pointercancel', release);

    themeToggle.addEventListener('click', () => {
        // A drag has already settled the theme by the time its click arrives
        if (moved) {
            moved = false;
            return;
        }
        applyTheme(isDark() ? 'light' : 'dark');
    });

    themeToggle.addEventListener('keydown', event => {
        const up = event.key === 'ArrowUp' || event.key === 'ArrowLeft';
        const down = event.key === 'ArrowDown' || event.key === 'ArrowRight';
        if (!up && !down) return;
        event.preventDefault();
        if (down !== isDark()) applyTheme(down ? 'dark' : 'light');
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

/**
 * Thumbwheels: drag up or down to roll the value, tap the upper or lower half to step by one.
 * The number field beneath each wheel is the keyboard and screen reader control.
 */
const WHEEL_FACES = 30;
const WHEEL_DEG_PER_PX = 180 / (Math.PI * 50); // surface tracks the finger on a 50px radius drum
const WHEEL_PX_PER_STEP = 7;
const WHEEL_TAP_SLOP = 5;

const wheelParams = {
    slitWidthInput: { get: () => currentSliceWidth, set: setSlitWidth },
    captureFpsInput: { get: () => currentCaptureFPS, set: setCaptureFPS }
};

wheels.forEach(wheel => {
    const param = wheelParams[wheel.dataset.wheelFor];
    const pocket = wheel.querySelector('.wheel__pocket');
    const drum = wheel.querySelector('.wheel__drum');

    for (let i = 0; i < WHEEL_FACES; i++) {
        const face = document.createElement('i');
        face.style.setProperty('--i', i);
        drum.appendChild(face);
    }

    let turn = 0;
    let pointerId = null;
    let startY = 0;
    let lastY = 0;
    let pending = 0;
    let rolled = false;

    // Returns false once the value is against its end stop
    const step = amount => {
        const before = param.get();
        param.set(before + amount);
        if (param.get() === before) return false;
        if (navigator.vibrate) navigator.vibrate(3);
        return true;
    };

    const rotate = (deg, animated) => {
        turn += deg;
        drum.classList.toggle('is-stepping', animated);
        drum.style.setProperty('--turn', `${turn}deg`);
    };

    // Positive pixels roll the value up
    const roll = px => {
        pending += px;
        const steps = Math.trunc(pending / WHEEL_PX_PER_STEP);
        if (steps !== 0) {
            pending -= steps * WHEEL_PX_PER_STEP;
            if (!step(steps)) {
                pending = 0;
                return;
            }
        }
        rotate(px * WHEEL_DEG_PER_PX, false);
    };

    pocket.addEventListener('pointerdown', event => {
        if (isCapturing || pointerId !== null) return;
        event.preventDefault();
        if (document.activeElement instanceof HTMLInputElement) document.activeElement.blur();
        commitCaptureInputs();
        pointerId = event.pointerId;
        startY = lastY = event.clientY;
        pending = 0;
        rolled = false;
        pocket.setPointerCapture(pointerId);
    });

    pocket.addEventListener('pointermove', event => {
        if (event.pointerId !== pointerId) return;
        if (!rolled && Math.abs(event.clientY - startY) < WHEEL_TAP_SLOP) return;
        rolled = true;
        roll(lastY - event.clientY);
        lastY = event.clientY;
    });

    pocket.addEventListener('pointerup', event => {
        if (event.pointerId !== pointerId) return;
        pointerId = null;
        if (rolled) return;
        const rect = pocket.getBoundingClientRect();
        const direction = event.clientY < rect.top + rect.height / 2 ? 1 : -1;
        if (step(direction)) rotate(direction * 12, true);
    });

    pocket.addEventListener('pointercancel', event => {
        if (event.pointerId === pointerId) pointerId = null;
    });

    pocket.addEventListener('wheel', event => {
        event.preventDefault();
        if (isCapturing) return;
        const px = event.deltaMode === 1 ? event.deltaY * WHEEL_PX_PER_STEP : event.deltaY / 4;
        roll(-px);
    }, { passive: false });
});

// Drag-to-pan exposure strip when overflowing horizontally
/**
 * Drag to scroll with a mouse or pen, and tell a drag from a click.
 * Fingers use the browser's own scrolling.
 */
function makePannable(element, onClick) {
    let from = null;
    let moved = false;

    element.addEventListener('pointerdown', event => {
        moved = false;
        if (event.pointerType === 'touch' || event.button !== 0) return;
        from = { x: event.clientX, y: event.clientY, left: element.scrollLeft, top: element.scrollTop };
    });

    element.addEventListener('pointermove', event => {
        if (!from) return;
        const dx = event.clientX - from.x;
        const dy = event.clientY - from.y;
        if (!moved && Math.hypot(dx, dy) > 4) {
            moved = true;
            element.setPointerCapture(event.pointerId);
            element.classList.add('is-dragging');
        }
        if (!moved) return;
        element.scrollLeft = from.left - dx;
        element.scrollTop = from.top - dy;
    });

    const end = () => {
        from = null;
        element.classList.remove('is-dragging');
    };
    element.addEventListener('pointerup', end);
    element.addEventListener('pointercancel', end);

    element.addEventListener('click', event => {
        if (!moved) onClick(event);
        moved = false;
    });
}

/**
 * Full-screen viewer: the scan fitted to the screen, or filling it to pan along.
 */
let viewerFilled = false;

function setViewable(viewable) {
    expandButton.hidden = !viewable;
    expandButton.parentElement.classList.toggle('is-viewable', viewable);
}

function layoutViewer() {
    const width = capturedSlices.length * activeSliceWidth;
    const height = captureVideoHeight;
    const across = viewerStage.clientWidth / width;
    const down = viewerStage.clientHeight / height;
    const fit = Math.min(across, down);
    // Filling stops at twice life size, or a thin scan would blow up into blur
    const fill = Math.min(Math.max(across, down), Math.max(2, fit));
    const canZoom = fill > fit * 1.1;
    viewerFilled = viewerFilled && canZoom;

    const scale = viewerFilled ? fill : fit;
    drawScan(viewerImage, Math.max(1, width * scale), Math.max(1, height * scale));
    viewer.classList.toggle('can-zoom', canZoom);
    viewer.classList.toggle('is-filled', viewerFilled);
    viewerZoom.disabled = !canZoom;
    viewerZoom.querySelector('.key__label').textContent = viewerFilled ? 'fit' : 'fill';
}

function openViewer() {
    if (isCapturing || capturedSlices.length === 0 || viewer.open) return;
    endSweep();
    viewerFilled = false;
    viewerMeta.textContent = stripMetaEl.textContent;
    viewer.showModal();
    layoutViewer();
}

/**
 * Switch between fit and fill, keeping the given point of the image in the middle.
 */
function toggleViewerZoom(x = 0.5, y = 0.5) {
    viewerFilled = !viewerFilled;
    layoutViewer();
    viewerStage.scrollLeft = x * viewerImage.offsetWidth - viewerStage.clientWidth / 2;
    viewerStage.scrollTop = y * viewerImage.offsetHeight - viewerStage.clientHeight / 2;
}

makePannable(slicePreviewContainer, openViewer);
expandButton.addEventListener('click', openViewer);

makePannable(viewerStage, event => {
    const box = viewerImage.getBoundingClientRect();
    const x = (event.clientX - box.left) / box.width;
    const y = (event.clientY - box.top) / box.height;
    if (x < 0 || x > 1 || y < 0 || y > 1) {
        viewer.close();
    } else if (viewer.classList.contains('can-zoom')) {
        toggleViewerZoom(x, y);
    }
});

viewerZoom.addEventListener('click', () => toggleViewerZoom());
document.getElementById('viewerSave').addEventListener('click', downloadImage);
document.getElementById('viewerClose').addEventListener('click', () => viewer.close());
viewer.addEventListener('close', () => {
    if (viewer.open) return;
    // Hand the full-size bitmap's memory back
    viewerImage.width = 0;
    viewerImage.height = 0;
});

// Spacebar shutter shortcut
document.addEventListener('keydown', event => {
    if (event.code !== 'Space' || event.repeat || viewer.open) return;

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

// Turning the phone swaps the camera's width and height mid-stream
preview.addEventListener('resize', syncPreviewFrameSize);

// Keep viewfinder and preview strip synchronized across responsive viewport changes
window.addEventListener('resize', () => {
    syncPreviewFrameSize();
    if (capturedSlices.length > 0) {
        updateSlicePreview();
    }
    if (viewer.open) {
        layoutViewer();
    }
});

// Initialize instrument state
drawGrille();
initializeTheme();
setSlitPosition(50);
setSlitWidth(SLICE_WIDTH, true);
setCaptureFPS(CAPTURE_FPS, true);
updateTelemetry(0);
getCameras();
