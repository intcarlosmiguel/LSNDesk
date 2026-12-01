'use strict';
const $ = id => document.getElementById(id);
let socket, peer, stream, role = null, candidates = [], generation = 0;
let agentReady = false, controlAllowed = false, localControl = false, transfer = null, downloadURL = null;
let controlRequestPending = false, fileActivity = false, codeExpiresAt = 0, copyTimer;
const notice = text => { $('notice').textContent = text; };

function busy(value, action = role) {
  $('share').disabled = value; $('connect').disabled = value; $('remote').disabled = value;
  $('connect-label').textContent = value && action === 'guest' ? 'Conectando…' : 'Conectar';
  $('share-label').textContent = value && action === 'share' ? 'Selecionando…' : 'Selecionar tela';
  $('connect').classList.toggle('is-loading', value && action === 'guest');
  $('share').classList.toggle('is-loading', value && action === 'share');
  $('connect-form').setAttribute('aria-busy', String(value && action === 'guest'));
}
function enterSession() {
  $('lobby').hidden = true; $('session').hidden = false;
  document.body.classList.toggle('session-active', true);
  $('session-title').focus();
}
function pending(title, description, interrupted = false) {
  $('session-pending').hidden = false;
  $('screen').setAttribute('aria-hidden', 'true'); $('screen').tabIndex = -1;
  $('session-pending').classList.toggle('is-interrupted', interrupted);
  $('pending-title').textContent = title; $('pending-description').textContent = description;
}
function finishPending() {
  $('session-pending').hidden = true;
  $('screen').removeAttribute('aria-hidden'); $('screen').tabIndex = 0;
}
function reset(sendEnd = true) {
  releaseLocal(); clearPeer(); generation++;
  if (sendEnd && socket?.readyState === WebSocket.OPEN) socket.send(JSON.stringify({type: 'end'}));
  if (socket) { socket.onclose = null; socket.close(); socket = null; }
  if (stream) { stream.getTracks().forEach(track => { track.onended = null; track.stop(); }); stream = null; }
  candidates = []; role = null; agentReady = false; controlRequestPending = false; codeExpiresAt = 0;
  $('agent-secret').value = ''; $('monitor-confirm').checked = false;
  $('agent-status').textContent = 'Agente nativo desconectado.';
  $('agent-setup').open = false;
  $('screen').srcObject = null; $('local-preview').srcObject = null;
  $('session').hidden = true; $('lobby').hidden = false; $('approval').hidden = true;
  $('share-ready').hidden = true; $('share-empty').hidden = false; $('copy').hidden = true;
  $('code').textContent = ''; $('copy-feedback').hidden = true; clearTimeout(copyTimer);
  $('control-dialog').close(); $('help-dialog').close();
  document.body.classList.toggle('session-active', false);
  busy(false); updateControl();
}
function send(type, payload) {
  if (socket?.readyState !== WebSocket.OPEN) throw new Error('Conexão com o servidor indisponível.');
  socket.send(JSON.stringify({type, payload}));
}
function createPeer() {
  // Direct/local connectivity; no third-party STUN service is configured.
  peer = new RTCPeerConnection({iceServers: []});
  peer.onicecandidate = event => { if (event.candidate) send('ice', event.candidate.toJSON()); };
  peer.ondatachannel = event => {
    if (event.channel.label === 'files' && !transfer) attachFiles(event.channel);
    else event.channel.close();
  };
  peer.ontrack = event => {
    $('screen').srcObject = event.streams[0]; $('screen').muted = false;
    if (peer.connectionState === 'connected') finishPending();
  };
  peer.onconnectionstatechange = () => {
    if (!peer) return;
    const state = peer.connectionState;
    if (state === 'connected') {
      if (role === 'host' || $('screen').srcObject) finishPending();
      notice('Conectado.');
    }
    if (['failed', 'disconnected', 'closed'].includes(state)) {
      releaseLocal();
      if (role === 'host' && controlAllowed && socket?.readyState === WebSocket.OPEN) send('control', {enabled: false});
      pending('Conexão interrompida', 'As entradas foram liberadas. Encerre a sessão e tente novamente.', true);
      notice('Não foi possível manter a conexão entre os dispositivos.');
    }
    updateControl();
  };
  updateControl(); return peer;
}
async function description(value) {
  await peer.setRemoteDescription(value);
  for (const candidate of candidates) await peer.addIceCandidate(candidate);
  candidates = [];
}
async function handle(data) {
  switch (data.type) {
    case 'created':
      $('agent-secret').value = data.agentToken;
      $('agent-command').textContent = `lsndesk-agent --server ${location.origin} --code ${data.code}`;
      $('code').textContent = data.code.match(/.{4}/g).join(' ');
      $('share-empty').hidden = true; $('share-ready').hidden = false; $('copy').hidden = false;
      codeExpiresAt = Date.now() + 600000; updateValidity();
      notice('Tela selecionada. Compartilhe o código com quem vai acessar.'); break;
    case 'request':
      $('approval').hidden = false; $('share-state').textContent = 'Solicitação recebida.';
      notice('Confirme com quem você compartilhou o código antes de permitir.'); break;
    case 'waiting':
      enterSession(); pending('Aguardando autorização', 'A outra pessoa precisa permitir a visualização. Você pode encerrar a solicitação.');
      $('session-state').textContent = 'Aguardando autorização';
      notice('Solicitação enviada.'); break;
    case 'approved':
      createPeer(); pending('Estabelecendo conexão', 'A visualização foi autorizada. Preparando a tela remota.');
      notice('Visualização autorizada.'); break;
    case 'start': {
      enterSession(); pending('Estabelecendo conexão', 'Conectando ao visitante.');
      createPeer(); attachFiles(peer.createDataChannel('files'));
      stream.getTracks().forEach(track => peer.addTrack(track, stream));
      const offer = await peer.createOffer(); await peer.setLocalDescription(offer); send('offer', peer.localDescription); break;
    }
    case 'offer': await description(data.payload); await peer.setLocalDescription(await peer.createAnswer()); send('answer', peer.localDescription); break;
    case 'answer': await description(data.payload); break;
    case 'ice': if (peer?.remoteDescription) await peer.addIceCandidate(data.payload); else candidates.push(data.payload); break;
    case 'agent-status':
      agentReady = data.ready === true;
      if (!agentReady) controlRequestPending = false;
      $('agent-status').textContent = agentReady ? `Agente conectado · ${data.backend}` : 'Agente nativo desconectado.';
      if (agentReady) $('agent-setup').open = false;
      updateControl(); break;
    case 'control-request':
      $('control-request').hidden = false; showControl();
      notice('O visitante solicitou controle de mouse e teclado.'); break;
    case 'control-rejected':
      controlRequestPending = false; updateControl();
      notice('Controle não autorizado. Você continua em modo de visualização.'); break;
    case 'control-state':
      controlAllowed = data.enabled === true; controlRequestPending = false;
      if (!controlAllowed) releaseLocal();
      $('control-request').hidden = true;
      if (controlAllowed) $('control-dialog').close();
      updateControl(); notice(controlAllowed ? 'Controle de mouse e teclado autorizado.' : 'Controle revogado. A sessão continua em modo de visualização.'); break;
    case 'peer-left':
      clearPeer(); candidates = []; $('approval').hidden = true; $('control-dialog').close();
      $('share-state').textContent = 'Aguardando nova solicitação.';
      $('session').hidden = true; $('lobby').hidden = false; document.body.classList.toggle('session-active', false);
      notice('O visitante se desconectou. Uma nova conexão precisará de autorização.'); break;
    case 'rejected': reset(false); notice('O outro computador recusou a solicitação.'); $('remote').focus(); break;
    case 'ended': reset(false); notice('A sessão foi encerrada pelo outro computador.'); break;
    case 'error':
      reset(false); showCodeError(data.message); notice('Não foi possível conectar. Confira o código e tente novamente.'); break;
  }
}
function openSocket(first) {
  socket = new WebSocket(`${location.protocol === 'https:' ? 'wss:' : 'ws:'}//${location.host}/ws`);
  socket.onopen = () => socket.send(JSON.stringify(first));
  let queue = Promise.resolve(); const epoch = generation;
  socket.onmessage = event => {
    queue = queue.then(() => { if (epoch === generation) return handle(JSON.parse(event.data)); })
      .catch(error => { reset(); notice(`Não foi possível conectar: ${error.message}`); });
  };
  socket.onclose = () => { reset(false); notice('Conexão com o servidor encerrada. Inicie uma nova sessão.'); };
  socket.onerror = () => notice('Não foi possível alcançar o servidor.');
}
$('share').onclick = async () => {
  if (!navigator.mediaDevices?.getDisplayMedia) { notice('O compartilhamento exige um navegador compatível em HTTPS ou localhost.'); return; }
  busy(true, 'share');
  try {
    stream = await navigator.mediaDevices.getDisplayMedia({video: true, audio: false});
    role = 'host'; updateControl();
    $('screen').srcObject = stream; $('screen').muted = true; $('local-preview').srcObject = stream;
    $('session-title').textContent = 'Este computador';
    stream.getVideoTracks()[0].onended = () => { reset(); notice('Compartilhamento encerrado.'); };
    openSocket({type: 'create'});
  } catch (error) {
    reset(); notice(error.name === 'NotAllowedError' ? 'Seleção cancelada. Nenhuma tela está sendo compartilhada.' : `Não foi possível selecionar a tela: ${error.message}`);
  }
};
function showCodeError(text) {
  $('remote-error').textContent = text; $('remote-error').hidden = false;
  $('remote').setAttribute('aria-invalid', 'true'); $('remote').focus();
}
function normalizeCode(value) { return value.replace(/[\s—-]/g, '').toUpperCase(); }
$('remote').oninput = () => {
  const field = $('remote'), raw = normalizeCode(field.value);
  const beforeCaret = normalizeCode(field.value.slice(0, field.selectionStart ?? field.value.length)).length;
  if (/^[A-F0-9]{0,12}$/.test(raw)) {
    field.value = raw.match(/.{1,4}/g)?.join(' ') || '';
    const caret = beforeCaret + Math.floor(Math.max(0, beforeCaret - 1) / 4);
    field.setSelectionRange(caret, caret);
  }
  field.removeAttribute('aria-invalid'); $('remote-error').hidden = true;
};
$('connect-form').onsubmit = event => {
  event.preventDefault(); if ($('connect').disabled) return;
  const code = normalizeCode($('remote').value);
  if (!/^[A-F0-9]{12}$/.test(code)) { showCodeError('Informe os 12 caracteres do código recebido.'); return; }
  $('remote-error').hidden = true; $('remote').removeAttribute('aria-invalid');
  busy(true, 'guest'); role = 'guest'; updateControl(); $('session-title').textContent = 'Computador remoto';
  notice('Solicitando conexão…'); openSocket({type: 'join', code});
};
$('approve').onclick = () => { $('approval').hidden = true; send('approve'); };
$('reject').onclick = () => { $('approval').hidden = true; $('share-state').textContent = 'Solicitação recusada.'; send('reject'); };
function endSession() { reset(); notice('Sessão encerrada. Nenhuma entrada remota permanece autorizada.'); }
$('end').onclick = endSession; $('stop-sharing').onclick = endSession;
$('copy').onclick = async () => {
  try {
    await navigator.clipboard.writeText(normalizeCode($('code').textContent));
    $('copy-feedback').hidden = false; clearTimeout(copyTimer);
    copyTimer = setTimeout(() => { $('copy-feedback').hidden = true; }, 2000);
    notice('Código copiado. Envie apenas para quem deve acessar.');
  } catch { notice('Selecione o código e copie manualmente.'); }
};
$('fullscreen').onclick = async () => {
  releaseLocal();
  try { await $('screen').requestFullscreen(); } catch { notice('Tela cheia indisponível neste navegador.'); }
};
window.addEventListener('beforeunload', () => reset());
function updateValidity() {
  $('code-validity').textContent = codeExpiresAt && Date.now() >= codeExpiresAt
    ? 'Código expirado para novos acessos. Pare e selecione a tela novamente.'
    : 'Válido para novas conexões por 10 minutos.';
}
setInterval(updateValidity, 30000);

function clearDownload() {
  if (downloadURL) URL.revokeObjectURL(downloadURL);
  downloadURL = null; $('download-file').hidden = true; $('download-file').removeAttribute('href');
}
function showFiles(open, focus = true) {
  releaseLocal(); $('files-panel').hidden = !open;
  $('session-shell').classList.toggle('files-open', open);
  $('toggle-files').setAttribute('aria-expanded', String(open));
  if (open) $('files-indicator').hidden = true;
  if (focus && !$('control-dialog').open && !$('help-dialog').open) $(open ? 'files-close' : 'toggle-files').focus();
}
$('toggle-files').onclick = () => showFiles($('files-panel').hidden);
$('files-close').onclick = () => showFiles(false);
function clearPeer() {
  releaseLocal(); controlAllowed = false; controlRequestPending = false;
  if (transfer) { transfer.close(); transfer = null; }
  if (peer) { peer.onconnectionstatechange = null; peer.close(); peer = null; }
  clearDownload(); fileActivity = false; $('file').value = '';
  $('incoming-file').hidden = true; $('cancel-send').hidden = true; $('cancel-receive').hidden = true;
  $('file-progress').hidden = true; $('receive-progress').hidden = true;
  $('send-progress-row').hidden = true; $('receive-progress-row').hidden = true;
  $('control-request').hidden = true; $('files-indicator').hidden = true;
  $('file-status').textContent = 'Aguardando canal de arquivos.';
  showFiles(false, false); syncFiles(); updateControl();
}
function fileSize(bytes) { return bytes < 1024 * 1024 ? `${(bytes / 1024).toFixed(1)} KiB` : `${(bytes / 1024 / 1024).toFixed(1)} MiB`; }
function syncFiles() {
  const ready = transfer && !transfer.closed && transfer.channel.readyState === 'open';
  const selected = $('file').files?.[0];
  $('file').disabled = !ready; $('choose-file').disabled = !ready;
  $('send-file').disabled = !ready || !selected || Boolean(transfer?.tx);
  $('send-file').hidden = !selected; $('selected-file').hidden = !selected;
  if (selected) $('selected-file').textContent = `${selected.name} · ${fileSize(selected.size)}`;
  $('file-empty').hidden = fileActivity || Boolean(selected) || Boolean(downloadURL);
}
function attachFiles(channel) {
  const current = new LSNFileTransfer(channel, {
    status: text => { if (transfer === current) $('file-status').textContent = text; },
    offer: incoming => {
      fileActivity = true; $('file-empty').hidden = true;
      $('incoming-name').textContent = incoming.name; $('incoming-size').textContent = `${fileSize(incoming.size)} · O arquivo só será salvo quando você escolher.`;
      $('incoming-file').hidden = false; $('files-indicator').hidden = false;
      showFiles(true);
    },
    accepted: () => { $('incoming-file').hidden = true; $('cancel-receive').hidden = false; },
    progress: (direction, bytes, total) => {
      const sending = direction === 'tx', percent = total ? Math.round(bytes / total * 100) : 100;
      const progress = $(sending ? 'file-progress' : 'receive-progress');
      $(sending ? 'send-progress-row' : 'receive-progress-row').hidden = false;
      $(sending ? 'send-percent' : 'receive-percent').textContent = `${percent}%`;
      progress.hidden = false; progress.value = percent;
    },
    received: (name, blob) => {
      clearDownload(); downloadURL = URL.createObjectURL(blob);
      $('download-file').href = downloadURL; $('download-file').download = name;
      $('download-file').textContent = `Salvar ${name} ↓`; $('download-file').hidden = false;
      fileActivity = true; syncFiles();
    },
    finished: direction => {
      if (transfer !== current) return;
      if (direction === 'tx') { $('cancel-send').hidden = true; $('file-progress').hidden = true; $('send-progress-row').hidden = true; }
      else { $('incoming-file').hidden = true; $('cancel-receive').hidden = true; $('receive-progress').hidden = true; $('receive-progress-row').hidden = true; }
      syncFiles();
    },
    closed: () => { if (transfer === current) syncFiles(); },
  });
  transfer = current;
  channel.onopen = () => {
    if (transfer !== current) return;
    syncFiles(); $('file-status').textContent = 'Pronto para transferir.';
  };
}
$('choose-file').onclick = () => { releaseLocal(); $('file').click(); };
$('file').onchange = syncFiles;
$('send-file').onclick = () => {
  const file = $('file').files?.[0];
  if (!file || !transfer) return;
  try { transfer.offer(file); fileActivity = true; syncFiles(); $('cancel-send').hidden = false; }
  catch (error) { $('file-status').textContent = error.message; }
};
$('accept-file').onclick = () => { clearDownload(); transfer?.accept(); };
$('reject-file').onclick = () => transfer?.reject();
$('cancel-send').onclick = () => transfer?.cancel('tx');
$('cancel-receive').onclick = () => transfer?.cancel('rx');
$('copy-agent').onclick = async () => {
  try { await navigator.clipboard.writeText($('agent-secret').value); notice('Segredo copiado. Cole somente no terminal deste computador.'); }
  catch { notice('Não foi possível copiar o segredo. Verifique a permissão de área de transferência.'); }
};
function showControl() {
  releaseLocal(); updateControl();
  if (!$('control-dialog').open) $('control-dialog').showModal();
}
$('settings').onclick = showControl;
$('setup-control').onclick = () => { showControl(); if (!agentReady) $('agent-setup').open = true; };
$('toggle-control').onclick = showControl;
$('control-close').onclick = () => $('control-dialog').close();
$('control-intro-close').onclick = () => $('control-dialog').close();
$('control-dismiss').onclick = () => {
  if (!$('control-request').hidden && role === 'host') send('control-reject');
  $('control-request').hidden = true; $('control-dialog').close();
};
$('help').onclick = () => { releaseLocal(); $('help-dialog').showModal(); };
$('help-close').onclick = () => $('help-dialog').close();
function updateFocus() {
  $('screen').classList.toggle('input-active', localControl && controlAllowed);
  $('focus-state').textContent = role === 'guest' && controlAllowed
    ? (localControl ? 'Mouse e teclado ativos' : 'Clique na tela para controlar')
    : (role === 'host' && controlAllowed ? 'Visitante com controle autorizado' : 'Somente visualização');
}
function updateControl() {
  const surface = stream?.getVideoTracks()[0]?.getSettings().displaySurface;
  const fullMonitor = !surface || surface === 'monitor';
  const connected = peer?.connectionState === 'connected';
  $('control-intro').hidden = role !== null; $('host-tools').hidden = role !== 'host'; $('guest-tools').hidden = role !== 'guest';
  $('monitor-field').hidden = !agentReady || controlAllowed || !fullMonitor;
  $('allow-control').disabled = !agentReady || !connected || !$('monitor-confirm').checked || !fullMonitor;
  $('allow-control').hidden = controlAllowed;
  $('revoke-control').hidden = role !== 'host' || !controlAllowed;
  $('control-dismiss').hidden = controlAllowed;
  $('request-control').disabled = !agentReady || !connected || controlAllowed || controlRequestPending;
  $('request-control').textContent = controlRequestPending ? 'Solicitação enviada' : 'Solicitar controle';
  $('send-escape').disabled = !controlAllowed || !connected;
  $('control-scope').textContent = !fullMonitor ? 'Para permitir controle, compartilhe um monitor inteiro. Encerre e selecione a tela novamente.'
    : controlAllowed ? 'O visitante pode interagir com este computador. Use Revogar controle na barra da sessão para interromper.'
    : !agentReady ? 'Conecte o agente neste computador para habilitar mouse e teclado.'
    : !connected ? 'O agente está pronto. Aguarde a conexão com o visitante para permitir controle.'
    : 'O agente está pronto. Confirme o monitor antes de permitir o controle.';
  $('control-status').textContent = controlAllowed ? 'Controle autorizado. Clique na imagem para usar mouse e teclado.'
    : controlRequestPending ? 'Solicitação enviada. Aguarde a autorização de quem compartilha.'
    : agentReady ? 'Somente visualização. Solicite autorização para controlar este computador.'
    : 'Somente visualização. O emissor precisa conectar o agente para habilitar o controle.';
  $('screen').classList.toggle('remote-control', role === 'guest' && controlAllowed);
  $('session-state').textContent = connected ? (controlAllowed ? 'Controle autorizado' : 'Somente visualização')
    : ['disconnected', 'failed', 'closed'].includes(peer?.connectionState) ? 'Conexão interrompida' : 'Conectando';
  $('session-state').classList.toggle('is-active', connected && controlAllowed);
  updateFocus();
}
$('monitor-confirm').onchange = () => {
  if (!$('monitor-confirm').checked && controlAllowed) send('control', {enabled: false});
  updateControl();
};
$('send-escape').onclick = () => { input({kind: 'key', code: 'Escape', down: true}); input({kind: 'key', code: 'Escape', down: false}); };
$('allow-control').onclick = () => { if (!$('allow-control').disabled) send('control', {enabled: true, monitor: true}); };
$('revoke-control').onclick = () => send('control', {enabled: false});
$('request-control').onclick = () => {
  if ($('request-control').disabled) return;
  send('control-request'); controlRequestPending = true; updateControl();
  notice('Solicitação de controle enviada.');
};
function input(event) {
  if (role === 'guest' && controlAllowed && socket?.readyState === WebSocket.OPEN && (event.kind === 'release' || peer?.connectionState === 'connected')) send('input', event);
}
function releaseLocal() {
  if (localControl) input({kind: 'release'});
  localControl = false; updateFocus();
}
const video = $('screen');
function position(event, clamp = false) {
  if (!video.videoWidth || !video.videoHeight) return null;
  const rect = video.getBoundingClientRect();
  const scale = Math.min(rect.width / video.videoWidth, rect.height / video.videoHeight);
  const width = video.videoWidth * scale, height = video.videoHeight * scale;
  let x = (event.clientX - rect.left - (rect.width - width) / 2) / width;
  let y = (event.clientY - rect.top - (rect.height - height) / 2) / height;
  if (!clamp && (x < 0 || x > 1 || y < 0 || y > 1)) return null;
  return {kind: 'move', x: Math.max(0, Math.min(1, x)), y: Math.max(0, Math.min(1, y))};
}
video.onpointerdown = event => {
  if (role !== 'guest' || !controlAllowed || event.button > 2 || peer?.connectionState !== 'connected') return;
  const point = position(event); if (!point) return;
  event.preventDefault(); video.focus(); localControl = true; updateFocus(); video.setPointerCapture(event.pointerId);
  input(point); input({kind: 'button', button: event.button, down: true});
};
let lastMove = 0;
video.onpointermove = event => {
  if (!localControl || document.activeElement !== video || performance.now() - lastMove < 33) return;
  const point = position(event, video.hasPointerCapture(event.pointerId));
  if (point) { lastMove = performance.now(); input(point); }
};
video.onpointerup = event => {
  if (localControl && event.button <= 2) {
    const point = position(event, true); if (point) input(point);
    input({kind: 'button', button: event.button, down: false});
  }
  if (video.hasPointerCapture(event.pointerId)) video.releasePointerCapture(event.pointerId);
};
video.onpointercancel = releaseLocal;
video.onlostpointercapture = () => { if (localControl) input({kind: 'release'}); };
video.oncontextmenu = event => { if (role === 'guest' && controlAllowed) event.preventDefault(); };
const specialKeys = new Set(['Backspace','Tab','Enter','Space','CapsLock','ShiftLeft','ShiftRight','ControlLeft','ControlRight','AltLeft','AltRight','MetaLeft','MetaRight','ArrowUp','ArrowLeft','ArrowRight','ArrowDown','Home','End','PageUp','PageDown','Insert','Delete','Minus','Equal','BracketLeft','BracketRight','Semicolon','Quote','Backquote','Backslash','Comma','Period','Slash','IntlBackslash']);
function keyboard(event, down) {
  if (!localControl || !controlAllowed) return;
  if (event.code === 'Escape') { event.preventDefault(); releaseLocal(); video.blur(); return; }
  if (!specialKeys.has(event.code) && !/^(Key[A-Z]|Digit[0-9]|F([1-9]|1[0-2]))$/.test(event.code)) return;
  event.preventDefault(); if (!event.repeat) input({kind: 'key', code: event.code, down});
}
video.onkeydown = event => keyboard(event, true);
video.onkeyup = event => keyboard(event, false);
video.onblur = releaseLocal;
video.addEventListener('wheel', event => {
  if (!localControl || document.activeElement !== video) return;
  event.preventDefault();
  const steps = delta => delta ? Math.sign(delta) * Math.min(10, Math.max(1, Math.round(Math.abs(delta) / (event.deltaMode === 0 ? 100 : 1)))) : 0;
  input({kind: 'scroll', x: steps(event.deltaX), y: steps(event.deltaY)});
}, {passive: false});
window.addEventListener('blur', releaseLocal);
document.addEventListener('visibilitychange', () => { if (document.hidden) releaseLocal(); });
setInterval(() => { if (localControl && !document.hidden && document.activeElement === video) input({kind: 'heartbeat'}); }, 1000);

updateControl(); syncFiles();
