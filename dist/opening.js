// Come from the main site (#from-home) or from signing in here: splash.css opens on that page's last frame, this same photograph. It has to know before the first paint;
// :target would only say so once the whole page has been read, and until then the ordinary opening plays.
let signedIn = false;
try { signedIn = sessionStorage.getItem('gpuq-signed-in') === '1'; sessionStorage.removeItem('gpuq-signed-in'); } catch {}
if (signedIn || location.hash === '#from-home') document.documentElement.classList.add('from-home');
