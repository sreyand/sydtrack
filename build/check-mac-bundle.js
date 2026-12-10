'use strict';

const { execFileSync } = require('node:child_process');
const { accessSync, constants } = require('node:fs');
const path = require('node:path');
const { Arch } = require('electron-builder');

module.exports = async function checkMacBundle({ electronPlatformName, appOutDir, packager, arch }) {
  if (electronPlatformName !== 'darwin') return;

  const name = packager.appInfo.productFilename;
  const app = path.join(appOutDir, name + '.app');
  const executable = path.join(app, 'Contents', 'MacOS', name);
  const tracker = path.join(app, 'Contents', 'Resources', 'app.asar.unpacked', 'node_modules', 'active-win', 'main');
  const cpu = Arch[arch] === 'x64' ? 'x86_64' : Arch[arch];
  for (const file of [executable, tracker]) {
    accessSync(file, constants.X_OK);
    execFileSync('/usr/bin/lipo', ['-verify_arch', cpu, file], { stdio: 'inherit' });
  }

  if (process.env.SYDTRACK_SIGN === '1') return;
  const { signAsync } = require('@electron/osx-sign');
  await signAsync({
    app,
    platform: 'darwin',
    identity: '-',
    identityValidation: false,
    preAutoEntitlements: false,
    preEmbedProvisioningProfile: false,
    gatekeeperAssess: false,
    optionsForFile: () => ({ hardenedRuntime: false, timestamp: 'none' })
  });
};
