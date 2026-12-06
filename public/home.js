// Scene starts in the approved 24 fps edit, including the last fade back to the market.
const cuts = [
  [0, 'market'], [140, 'shop'], [376, 'street'], [614, 'room'], [852, 'market'],
];
const stage = document.querySelector('.stage');
const film = document.querySelector('.film');
const controls = document.querySelector('.film-controls');
const playback = document.querySelector('#playback');
const sound = document.querySelector('#sound');
const portrait = matchMedia('(max-aspect-ratio: 9/10)');
const mediaRoot = location.protocol === 'file:' ? '../outputs/' : './outputs/';
const reduceMotion = matchMedia('(prefers-reduced-motion: reduce)');
const form = document.querySelector('#plan-form');
const input = document.querySelector('#plan');
let wantsPlayback = !reduceMotion.matches;
let restoreTime = 0;
let frameCallback;

function updateScene(time) {
  const frame = Math.round(time * 24);
  const nextScene = cuts.findLast(([firstFrame]) => firstFrame <= frame)[1];
  film.toggleAttribute('data-room', nextScene === 'room');
  if (!input.readOnly && !form.contains(document.activeElement)) {
    if (stage.dataset.scene !== nextScene) stage.dataset.scene = nextScene;
  }
  stage.toggleAttribute('data-glare', frame >= 838 && frame < 860);
}

function sampleFrame(_, metadata) {
  updateScene(metadata.mediaTime);
  frameCallback = film.requestVideoFrameCallback(sampleFrame);
}

function updateButton(button, on, label) {
  button.toggleAttribute('data-on', on);
  button.setAttribute('aria-label', label);
  button.title = label;
}

function updateControls() {
  controls.hidden = stage.hidden || film.hidden;
  updateButton(playback, !film.paused, film.paused ? '播放动画' : '暂停动画');
  updateButton(sound, !film.muted, film.muted ? '开启声音' : '静音');
}

function playIfRequested() {
  if (!wantsPlayback || document.hidden || stage.hidden) return;
  film.play().catch(updateControls);
}

function selectFilm() {
  if (stage.hidden) return;
  const view = portrait.matches ? 'portrait' : 'landscape';
  const source = mediaRoot + 'four-act-film/four-acts-' + view + '.mp4';
  if (film.getAttribute('src') === source) return;
  if (film.readyState >= HTMLMediaElement.HAVE_METADATA) restoreTime = film.currentTime;
  film.poster = mediaRoot + 'homepage-b-preview/media/' + (portrait.matches ? 'mobile' : 'desktop') + '.jpg';
  if (location.protocol === 'file:') stage.style.backgroundImage = 'url("' + film.poster + '")';
  film.hidden = true;
  updateControls();
  film.src = source;
}

film.addEventListener('loadedmetadata', () => {
  film.hidden = false;
  updateControls();
  if (restoreTime) film.currentTime = Math.min(restoreTime, film.duration);
  updateScene(restoreTime);
  playIfRequested();
});
film.addEventListener('play', () => {
  updateControls();
  if (film.requestVideoFrameCallback && frameCallback === undefined) {
    frameCallback = film.requestVideoFrameCallback(sampleFrame);
  }
});
film.addEventListener('pause', () => {
  if (frameCallback !== undefined) film.cancelVideoFrameCallback(frameCallback);
  frameCallback = undefined;
  updateControls();
});
film.addEventListener('seeked', () => updateScene(film.currentTime));
film.addEventListener('timeupdate', () => {
  if (frameCallback === undefined) updateScene(film.currentTime);
});
film.addEventListener('volumechange', updateControls);
film.addEventListener('error', () => {
  film.hidden = true;
  updateScene(0);
  updateControls();
});

playback.addEventListener('click', () => {
  wantsPlayback = film.paused;
  if (!wantsPlayback) film.pause();
  else if (film.error) film.load();
  else playIfRequested();
});
sound.addEventListener('click', () => { film.muted = !film.muted; });
document.addEventListener('visibilitychange', () => {
  if (document.hidden) film.pause();
  else playIfRequested();
});
reduceMotion.addEventListener('change', () => {
  wantsPlayback = !reduceMotion.matches;
  if (wantsPlayback) playIfRequested();
  else film.pause();
});
portrait.addEventListener('change', selectFilm);
new MutationObserver(() => {
  updateControls();
  if (stage.hidden) film.pause();
  else {
    selectFilm();
    playIfRequested();
  }
}).observe(stage, { attributes: true, attributeFilter: ['hidden'] });
selectFilm();

form.addEventListener('focusout', () => {
  requestAnimationFrame(() => updateScene(film.currentTime));
});
