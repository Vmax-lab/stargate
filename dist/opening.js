// Come from the main site (#from-home): splash.css opens on the main site's last frame. It has to know before the first paint;
// :target would only say so once the whole page has been read, and until then the ordinary opening plays.
if (location.hash === '#from-home') document.documentElement.classList.add('from-home');
