const frame = document.querySelector('iframe');
const scene = document.querySelector('#scene');
const buttons = [...document.querySelectorAll('[data-device]')];
const initial = new URLSearchParams(location.search).get('device');
let device = ['ipad','iphone'].includes(initial) ? initial : (Math.min(screen.width, screen.height) >= 700 ? 'ipad' : 'iphone');
function show() {
  document.body.dataset.device = device;
  for (const button of buttons) button.setAttribute('aria-pressed', String(button.dataset.device === device));
  frame.src = 'screen.html?device=' + device + '&scene=' + scene.value;
}
for (const button of buttons) button.onclick = () => {
  device = button.dataset.device;
  show();
};
scene.onchange = show;
show();
