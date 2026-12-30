# Scrollsy

Offline desktop screenshot, scrolling capture, and English text extraction app.

## Features
- Normal screenshot and manual scrolling screenshot.
- Offline **Extract Text** button powered by Tesseract.js with bundled English language files.
- Runs in the system tray (Windows) or menu bar (Mac) and can start with your computer.
- Global shortcut: `Ctrl + Shift + C` on Windows, `Cmd + Shift + C` on Mac (changeable in Settings).

## Privacy
All screenshots and extracted text stay on your computer. Scrollsy does not collect, track, or upload anything.

## Usage Notice
Only capture content you are allowed to.

## Build Installers
Push this folder to a public GitHub repository. The included workflow in `.github/workflows/build.yml` builds the Windows `.exe` installer and both ad-hoc signed Mac `.dmg` installers (`arm64` and `x64`) and publishes them to **Releases**.

## Licenses
- Scrollsy is released under the **MIT License** with no warranty (see `LICENSE`).
- Third-party components are listed in `THIRD_PARTY_LICENSES.txt`.
