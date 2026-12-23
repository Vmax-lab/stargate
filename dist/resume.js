// Return from the main portal to the page this tab left before going there.
// Consumes the same-tab target once and falls back to the resources view.
import {consumeResumeTarget} from './navigation.js';
const target=consumeResumeTarget({team:globalThis.GPUQ_OWN_ACCOUNTS===true});
location.replace(target);
