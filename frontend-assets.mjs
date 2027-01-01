// Explicit frontend-only additions shared by the demo and the production portal.
// Keep static asset registration separate from every API and execution route.
// Noto Sans SC shards cut by scripts/build-noto-sc-shards.py; fonts-sc.css lists their ranges.
export const NOTO_SC_SHARDS = 14;
export const STARBASE_ASSETS = Object.fromEntries([
  'themes/aispace.css','themes/aispace.js',
  'workshop-flag.js','workshop-platform.js','workshop-native.js','workshop-package.js','workshop-ui.js','workshop-examples.js','workshop-runtime.js','workshop.css',
  'starbase-tokens.css', 'starbase-shell.css', 'starbase-controls.css', 'starbase-status.css', 'starbase-surfaces.css', 'starbase-overlays.css', 'starbase-responsive.css', 'starbase-motion.css', 'starbase-navigation-glass.css',
  'announcement-ui.js','announcement-appearance.js','announcements.css',
  'fonts.css', 'starbase.css', 'shell.css', 'workbench.css', 'terminal.css', 'sky.css', 'engine.css', 'resources.css', 'jobs-room.css', 'projects-room.css', 'data-room.css', 'collab-room.css', 'jobs-room.js', 'job-state-ui.js', 'server-cap.js', 'server-cap-ui.js', 'sheet-ui.js', 'apple-touch-icon.png', 'members.css', 'copy-help.css',
  'shell-ui.js', 'control-ui.js', 'attention-state.js', 'workbench-ui.js', 'training-storage-ui.js', 'motion-ui.js', 'flow-ui.js', 'patch-ui.js', 'copy-help-ui.js', 'opening.js', 'startup-ui.js', 'sky-ui.js', 'engine-ui.js', 'plan-ui.js', 'sky/limb.avif', 'sky/limb.webp', 'sky/limb-tall.avif', 'sky/limb-tall.webp', 'turn-ui.js', 'portal-shell.css', 'splash.css', 'navigation.js', 'toast-ui.js',
  'favicon.svg', 'favicon.ico', 'mask-icon.svg',
  'task-display-ui.js',
  'pass-menu-ui.js', 'places/home.webp', 'places/orbit.webp', 'places/house.webp', 'sky/earth-wide.webp', 'sky/earth-tall.webp', 'sky/ground-wide.webp', 'sky/ground-tall.webp', 'sky/flights.webp', 'signed-out.html', 'signed-out.css', 'signed-out.js', 'state.css', 'resume.js',
  'job-history-ui.js',
  'job-results-ui.js', 'time-format.js', 'trash-ui.js', 'file-transfer-ui.js', 'local-import-ui.js', 'dataset-upload-ui.js',
  'maintenance-state.js', 'maintenance-experience.css',
  'admin-ui.js', 'admin.css', 'admin-room.js', 'admin-room.css',
  'vendor/fonts/gantry-regular.woff2',
  'vendor/fonts/gantry-bold.woff2',
  'vendor/fonts/GeistMono-Variable.woff2',
  'fonts-sc.css',
  ...Array.from({length: NOTO_SC_SHARDS}, (_, index) => `vendor/fonts/noto-sans-sc/noto-sans-sc-${String(index).padStart(2, '0')}.woff2`),
].map(file => ['/' + file, file]));
