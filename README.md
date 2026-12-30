# Scrollsy (Windows)

Simple, offline Windows desktop app for **scrolling screenshots** and **offline English text extraction**.

## Features
- **Scrolling Screenshot only**: Drag an area, click **Start Scrolling**, scroll slowly down (automatically stops at **5,000 px**), and click **Done**.
- **Offline Extract Text**: Powered by Tesseract.js with English language files packed inside the app. Serves the local dictionary over temporary `127.0.0.1` loopback memory with zero internet access.
- **System Tray Ready**: Runs quietly in the Windows tray and can start with Windows.
- **Global Shortcut**: `Ctrl + Shift + C` (changeable in Settings).

## Privacy
All screenshots and extracted text stay on your PC. Scrollsy does not collect, track, or upload anything.

## Usage Notice
Only capture content you are allowed to.

## Build Windows Installer
Push this folder to a public GitHub repository. The included workflow in `.github/workflows/build.yml` builds the Windows `.exe` installer and publishes it to **Releases**.

> Note: Because the Windows installer is unsigned, Windows SmartScreen may show "Windows protected your PC" on first run. Click **More info → Run anyway**.

## Licenses
- Scrollsy is released under the **MIT License** with no warranty (see `LICENSE`).
- Third-party components are listed in `THIRD_PARTY_LICENSES.txt`.
