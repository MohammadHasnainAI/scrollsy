const { execFileSync } = require('child_process');
const path = require('path');

/**
 * Ad-hoc signs the macOS .app bundle after electron-builder packs it
 * (before creating the .dmg). Prevents Apple Silicon Macs from reporting
 * the app as damaged without requiring a paid certificate.
 */
exports.default = async function afterPack(context) {
  if (context.electronPlatformName !== 'darwin') {
    return;
  }

  const appName = `${context.packager.appInfo.productFilename}.app`;
  const appPath = path.join(context.appOutDir, appName);

  try {
    execFileSync('xattr', ['-cr', appPath], { stdio: 'inherit' });
  } catch {
    // Skip if xattr has nothing to clear
  }

  execFileSync('codesign', ['--force', '--deep', '--sign', '-', appPath], {
    stdio: 'inherit',
  });

  execFileSync('codesign', ['--verify', '--deep', '--strict', appPath], {
    stdio: 'inherit',
  });
};
