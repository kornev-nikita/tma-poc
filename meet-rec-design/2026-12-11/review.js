const frame = document.querySelector('iframe');
const scene = document.querySelector('#scene');
const deviceButtons = [...document.querySelectorAll('button[data-device]')];
const layoutButtons = [...document.querySelectorAll('button[data-layout]')];
const params = new URLSearchParams(location.search);
let device = ['ipad', 'iphone'].includes(params.get('device')) ? params.get('device') :
  (Math.min(screen.width, screen.height) >= 700 ? 'ipad' : 'iphone');
let layout = ['focus', 'notebook', 'compact'].includes(params.get('layout')) ? params.get('layout') : 'focus';
function setLayout(name) {
  layout = name;
  for (const button of layoutButtons) button.setAttribute('aria-pressed', String(button.dataset.layout === layout));
  frame.contentWindow?.postMessage({type:'meetrec-layout',layout}, '*');
}
function navigate() {
  document.body.dataset.device = device;
  for (const button of deviceButtons) button.setAttribute('aria-pressed', String(button.dataset.device === device));
  frame.src = 'screen.html?' + new URLSearchParams({device, scene:scene.value, layout, rev:'minimal-qa2'});
}
for (const button of layoutButtons) button.onclick = () => setLayout(button.dataset.layout);
for (const button of deviceButtons) button.onclick = () => {
  if (device === button.dataset.device) return;
  device = button.dataset.device;
  navigate();
};
scene.onchange = navigate;
frame.addEventListener('load', () => setLayout(layout));
setLayout(layout);
navigate();
