# Slit-Scan Camera

A web-based application that creates slit-scan photography effects using your computer's camera. This application captures vertical slices of your camera feed and combines them to create unique time-based visual effects.

## Features

- Phone-first camera layout that fits one screen, in portrait or landscape
- Real-time camera preview that always shows the full frame being captured
- Live slit-scan image construction
- Slit position anywhere across the frame
- Slit width (1–100 px) and capture rate (1–120 fps) on thumbwheels
- Full-screen view of the finished scan
- Save the full-resolution image as PNG (opens the share sheet on phones)
- Light and dark themes

## How to Use

1. Open the application in a modern web browser and allow camera access
2. Drag across the viewfinder, or use the slider, to place the orange slit
3. Roll the wheels to set slit width and fps. Tap the top or bottom half of a wheel to step by one, or type in the number below it
4. Press the orange shutter (or the space bar) to start scanning, and again to stop
5. Swipe the exposure strip to look over the result, or tap it to see it full screen. Tap the image there to fill the screen and pan along it
6. Press **save** or **clear**

## Technical Requirements

- Modern web browser with support for:
  - MediaDevices API
  - Canvas API
  - ES6+ JavaScript features
- Camera access permissions
- HTTPS connection (required for camera access in most browsers)

## Browser Compatibility

- Chrome 60+
- Firefox 55+
- Safari 11+
- Edge 79+

## Development

To run this application locally:

1. Clone the repository
2. Serve the files using a local web server
3. Open the application in your browser

For development, you can use any static file server. For example, with Python:

```bash
# Python 3
python -m http.server 8000

# Python 2
python -m SimpleHTTPServer 8000
```

Then visit `http://localhost:8000` in your browser.

## License

MIT License - feel free to use and modify for your own projects.

## Contributing

Contributions are welcome! Please feel free to submit a Pull Request. 