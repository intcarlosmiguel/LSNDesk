'use strict';
// Only served by tests/browser_fixture.py. No access to desktop or personal files.
const canvas = document.createElement('canvas'); canvas.width = 640; canvas.height = 360;
const context = canvas.getContext('2d'); let frame = 0;
setInterval(() => {
  context.fillStyle = '#232421'; context.fillRect(0, 0, 640, 360);
  context.fillStyle = '#e0dfd8'; context.font = '24px sans-serif';
  context.fillText('LSNDesk — tela sintética de teste', 55, 150);
  context.fillText(`Frame ${frame++}`, 55, 200);
}, 100);
navigator.mediaDevices.getDisplayMedia = async () => {
  const stream = canvas.captureStream(10); const track = stream.getVideoTracks()[0];
  const settings = track.getSettings.bind(track);
  track.getSettings = () => ({...settings(), displaySurface: 'monitor'});
  return stream;
};
const banner = document.createElement('p');
banner.textContent = 'TESTE LOCAL: vídeo sintético. Nenhum desktop é capturado.';
banner.className = 'test-banner'; document.getElementById('lobby').prepend(banner);
const button = document.createElement('button'); button.textContent = 'Selecionar arquivo de teste';
button.onclick = () => {
  const files = new DataTransfer(); files.items.add(new File(['LSNDesk arquivo de teste\n'.repeat(4000)], 'lsndesk-teste.txt'));
  document.getElementById('file').files = files.files;
  document.getElementById('file').dispatchEvent(new Event('change'));
};
button.className = 'button-quiet'; document.getElementById('file').after(button);
