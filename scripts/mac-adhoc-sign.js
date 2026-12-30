#!/usr/bin/env node
'use strict';

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

function run(cmd, args) {
  execFileSync(cmd, args, { stdio: 'inherit' });
}

function walk(dir, results = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isSymbolicLink()) continue;
    if (entry.isDirectory()) {
      results.push({ fullPath, isDir: true, depth: fullPath.split(path.sep).length });
      walk(fullPath, results);
    } else {
      results.push({ fullPath, isDir: false, depth: fullPath.split(path.sep).length });
    }
  }
  return results;
}

function isMachOOrSignableFile(fullPath) {
  const lower = fullPath.toLowerCase();
  return lower.endsWith('.dylib') || lower.endsWith('.so') || lower.endsWith('.node');
}

function isSignableBundle(fullPath) {
  const lower = fullPath.toLowerCase();
  return (
    lower.endsWith('.framework') ||
    lower.endsWith('.app') ||
    lower.endsWith('.xpc') ||
    lower.endsWith('.appex') ||
    lower.endsWith('.plugin')
  );
}

/**
 * electron-builder afterPack hook:
 * When building macOS without a paid Developer ID (CSC_IDENTITY_AUTO_DISCOVERY=false),
 * electron-builder skips signing and leaves modified Electron/helper signatures broken.
 * On Apple Silicon (especially macOS 15/26/27), a broken signature triggers "damaged"
 * and hides the "Open Anyway" button in System Settings -> Privacy & Security.
 * This hook cleanly clears detritus and applies a valid inside-out ad-hoc signature.
 */
exports.default = async function macAdhocSign(context) {
  if (context.electronPlatformName !== 'darwin' || process.platform !== 'darwin') {
    return;
  }

  const productName = context.packager.appInfo.productFilename;
  const appPath = path.join(context.appOutDir, `${productName}.app`);
  if (!fs.existsSync(appPath)) {
    throw new Error(`[mac-adhoc-sign] App bundle not found: ${appPath}`);
  }

  console.log(`[mac-adhoc-sign] Clearing extended attributes on ${appPath}`);
  try {
    run('xattr', ['-cr', appPath]);
  } catch (err) {
    console.warn('[mac-adhoc-sign] xattr -cr warning:', err.message);
  }

  const entries = walk(appPath);

  // 1. Sign loose native libraries (.dylib/.so/.node) deepest-first
  const looseFiles = entries
    .filter((e) => !e.isDir && isMachOOrSignableFile(e.fullPath))
    .sort((a, b) => b.depth - a.depth);
  for (const item of looseFiles) {
    run('codesign', ['--force', '--sign', '-', item.fullPath]);
  }

  // 2. Sign nested helper executables inside Helpers directories (e.g. chrome_crashpad_handler).
  // Do NOT sign Contents/MacOS/* executables of .app bundles here: signing an .app's main
  // executable triggers bundle validation before its nested .framework subcomponents are signed,
  // which fails on unsigned x64 Electron Framework.framework. Each .app signs its own MacOS binary
  // when the bundle itself is signed in steps 3 and 4.
  const helperBins = entries
    .filter((e) => {
      if (e.isDir) return false;
      const norm = e.fullPath.split(path.sep).join('/');
      if (!/\/Helpers\//.test(norm)) return false;
      try {
        const st = fs.statSync(e.fullPath);
        return (st.mode & 0o111) !== 0;
      } catch (_) {
        return false;
      }
    })
    .sort((a, b) => b.depth - a.depth);
  for (const item of helperBins) {
    run('codesign', ['--force', '--sign', '-', item.fullPath]);
  }

  // 3. Sign nested bundles (.framework, helper .app, etc.) deepest-first
  const nestedBundles = entries
    .filter((e) => e.isDir && isSignableBundle(e.fullPath))
    .sort((a, b) => b.depth - a.depth);
  for (const item of nestedBundles) {
    run('codesign', ['--force', '--sign', '-', item.fullPath]);
  }

  // 4. Sign the outer .app bundle and strictly verify the full seal
  console.log(`[mac-adhoc-sign] Signing outer bundle: ${appPath}`);
  run('codesign', ['--force', '--sign', '-', appPath]);
  console.log(`[mac-adhoc-sign] Verifying signature: ${appPath}`);
  run('codesign', ['--verify', '--deep', '--strict', '--verbose=2', appPath]);
  console.log(`[mac-adhoc-sign] OK: ${appPath}`);
};
