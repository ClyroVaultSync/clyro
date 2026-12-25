/**
 * How to install the extension from its zip until it's listed on the Chrome Web
 * Store. Every "Download for Chrome" spot shows these same steps, as the numbered
 * list in ExtensionInstallSteps, so they can't drift apart.
 */
export const EXTENSION_INSTALL_STEPS = [
  'Download the extension zip and unzip it.',
  'Open chrome://extensions and turn on Developer mode.',
  'Click Load unpacked and choose the unzipped folder.'
] as const;
