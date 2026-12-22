const log = [];
const previous = new Map();
const seen = new Map();
window.__padLog = log;
window.__padSeen = seen;

const AXIS_DEADZONE = 0.5;

function esc(value) {
  return String(value).replace(
    /[&<>"]/g,
    (character) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[character],
  );
}

function render(pads) {
  const host = document.getElementById('pads');
  if (pads.length === 0) return;
  host.innerHTML = pads.map((pad) => {
    const buttons = pad.buttons.map((button, index) => {
      const partial = button.value > 0 && button.value < 1;
      const label = index + (partial ? ':' + button.value.toFixed(2) : '');
      return '<span class="btn ' + (button.pressed ? 'on' : '') + '">' + label + '</span>';
    }).join('');
    const axes = pad.axes.map((axis, index) => {
      const live = Math.abs(axis) > AXIS_DEADZONE;
      const label = 'a' + index + ':' + axis.toFixed(2);
      return '<span class="btn ' + (live ? 'on' : '') + '">' + label + '</span>';
    }).join('');
    return (
      '<div class="card"><div><strong>index ' + pad.index + '</strong> &middot; mapping "' +
      esc(pad.mapping) + '" &middot; ' + pad.buttons.length + ' buttons &middot; ' +
      pad.axes.length + ' axes</div><div class="dim">' + esc(pad.id) +
      '</div><div class="grid">' + buttons + '</div><div class="grid">' + axes + '</div></div>'
    );
  }).join('');
}

function poll() {
  const pads = [...(navigator.getGamepads ? navigator.getGamepads() : [])].filter(Boolean);
  for (const pad of pads) {
    const before = previous.get(pad.index) || [];
    pad.buttons.forEach((button, index) => {
      if (button.pressed && !before[index]) {
        log.unshift('pad ' + pad.index + '  button ' + index);
        seen.set('b' + index, (seen.get('b' + index) || 0) + 1);
      }
    });
    previous.set(pad.index, pad.buttons.map((button) => button.pressed));
    pad.axes.forEach((axis, index) => {
      if (Math.abs(axis) > AXIS_DEADZONE) seen.set('a' + index, (seen.get('a' + index) || 0) + 1);
    });
    window.__padInfo = {
      index: pad.index, id: pad.id, mapping: pad.mapping,
      buttons: pad.buttons.length, axes: pad.axes.length,
    };
  }
  render(pads);
  document.getElementById('log').textContent = log.slice(0, 40).join('\n');
  requestAnimationFrame(poll);
}

window.addEventListener('gamepadconnected', (event) => {
  log.unshift('connected: index ' + event.gamepad.index + ' "' + event.gamepad.id + '" mapping "' + event.gamepad.mapping + '"');
});

requestAnimationFrame(poll);