/* Reliable bidirectional file transfer. One incoming and one outgoing file at a time. */
'use strict';
class LSNFileTransfer {
  static LIMIT = 100 * 1024 * 1024;
  static CHUNK = 16 * 1024;
  constructor(channel, hooks = {}) {
    this.channel = channel; this.hooks = hooks; this.tx = null; this.rx = null; this.closed = false;
    channel.binaryType = 'arraybuffer'; channel.bufferedAmountLowThreshold = 64 * 1024;
    channel.onmessage = event => {
      try { this.receive(event.data); } catch (error) { this.fail(error.message); }
    };
    channel.onclose = () => this.close();
    channel.onerror = () => this.fail('Falha no canal de arquivos.');
  }
  emit(type, extra = {}) {
    if (this.channel.readyState !== 'open') throw new Error('Canal de arquivos indisponível.');
    this.channel.send(JSON.stringify({type, ...extra}));
  }
  arm(item, direction, duration = 60000) {
    clearTimeout(item.timer);
    item.timer = setTimeout(() => this.cancel(direction, 'Transferência expirada.'), duration);
  }
  offer(file) {
    if (this.closed || this.channel.readyState !== 'open') throw new Error('Canal de arquivos indisponível.');
    if (this.tx) throw new Error('Já há um arquivo sendo enviado.');
    if (!Number.isSafeInteger(file.size) || file.size < 0 || file.size > LSNFileTransfer.LIMIT) throw new Error('O limite é 100 MiB por arquivo.');
    const id = globalThis.crypto.randomUUID();
    this.tx = {id, file, size: file.size, sent: 0, pumping: false};
    this.arm(this.tx, 'tx');
    this.emit('file-offer', {id, name: LSNFileTransfer.safeName(file.name), size: file.size});
    this.hooks.status?.('Aguardando o destinatário aceitar o arquivo.');
  }
  static safeName(value) {
    return String(value).split(/[\\/]/).pop().replace(/[\x00-\x1f\x7f<>:"|?*]/g, '_').slice(0, 180).replace(/[. ]+$/g, '') || 'arquivo';
  }
  receive(data) {
    if (this.closed) return;
    if (typeof data !== 'string') {
      if (!(data instanceof ArrayBuffer) || data.byteLength <= 36 || data.byteLength > LSNFileTransfer.CHUNK + 36) throw new Error('Bloco de arquivo inválido.');
      const id = new TextDecoder().decode(data.slice(0, 36));
      if (this.rx?.id !== id) return; // Discard chunks already in flight after cancellation.
      const chunk = data.slice(36);
      if (!this.rx.accepted || this.rx.received + chunk.byteLength > this.rx.size) throw new Error('Bloco de arquivo inválido.');
      this.rx.parts.push(chunk); this.rx.received += chunk.byteLength;
      this.arm(this.rx, 'rx', 30000);
      this.hooks.progress?.('rx', this.rx.received, this.rx.size);
      return;
    }
    if (data.length > 2048) throw new Error('Mensagem de arquivo muito grande.');
    const message = JSON.parse(data);
    if (!message || typeof message !== 'object' || typeof message.id !== 'string' || !/^[a-f0-9-]{36}$/.test(message.id)) throw new Error('Mensagem de arquivo inválida.');
    switch (message.type) {
      case 'file-offer':
        if (this.rx || !Number.isSafeInteger(message.size) || message.size < 0 || message.size > LSNFileTransfer.LIMIT || typeof message.name !== 'string') {
          this.emit('file-reject', {id: message.id}); return;
        }
        this.rx = {id: message.id, name: LSNFileTransfer.safeName(message.name), size: message.size, received: 0, parts: [], accepted: false};
        this.arm(this.rx, 'rx');
        this.hooks.offer?.(this.rx);
        break;
      case 'file-accept':
        if (this.tx?.id === message.id && !this.tx.pumping) {
          this.tx.pumping = true;
          const sending = this.tx;
          this.pump(sending).catch(error => { if (!this.closed && this.tx === sending) this.cancel('tx', error.message); });
        }
        break;
      case 'file-reject':
        if (this.tx?.id === message.id) this.finish('tx', 'Arquivo recusado.');
        break;
      case 'file-cancel':
        if (this.rx?.id === message.id) this.finish('rx', 'Recebimento cancelado.');
        if (this.tx?.id === message.id) this.finish('tx', 'Envio cancelado.');
        break;
      case 'file-end': {
        const incoming = this.rx;
        if (!incoming || incoming.id !== message.id) return;
        if (!incoming.accepted || incoming.received !== incoming.size) throw new Error('Arquivo incompleto.');
        const blob = new Blob(incoming.parts, {type: 'application/octet-stream'});
        this.emit('file-complete', {id: incoming.id});
        this.finish('rx', 'Arquivo recebido. Clique em Salvar para baixar.');
        this.hooks.received?.(incoming.name, blob);
        break;
      }
      case 'file-complete':
        if (this.tx?.id !== message.id) return;
        if (this.tx.sent !== this.tx.size || !this.tx.ended) throw new Error('Confirmação de arquivo inválida.');
        this.finish('tx', 'Arquivo entregue ao destinatário.'); break;
      default: throw new Error('Mensagem de arquivo desconhecida.');
    }
  }
  accept() {
    if (!this.rx || this.rx.accepted) return;
    this.rx.accepted = true; this.arm(this.rx, 'rx', 30000);
    this.emit('file-accept', {id: this.rx.id}); this.hooks.accepted?.();
  }
  reject() {
    if (!this.rx || this.rx.accepted) return;
    this.emit('file-reject', {id: this.rx.id}); this.finish('rx', 'Arquivo recusado.');
  }
  async drain() {
    if (this.channel.readyState !== 'open') throw new Error('Canal encerrado.');
    if (this.channel.bufferedAmount <= 256 * 1024) return;
    await new Promise((resolve, reject) => {
      const cleanup = () => {
        clearTimeout(timer); this.channel.removeEventListener('bufferedamountlow', low);
        this.channel.removeEventListener('close', closed);
      };
      const low = () => { cleanup(); resolve(); };
      const closed = () => { cleanup(); reject(new Error('Canal encerrado.')); };
      const timer = setTimeout(() => { cleanup(); reject(new Error('Tempo de envio esgotado.')); }, 15000);
      this.channel.addEventListener('bufferedamountlow', low);
      this.channel.addEventListener('close', closed);
    });
  }
  async pump(item) {
    while (item.sent < item.size && this.tx === item && !this.closed) {
      await this.drain();
      const chunk = await item.file.slice(item.sent, item.sent + LSNFileTransfer.CHUNK).arrayBuffer();
      if (this.tx !== item || this.closed) return;
      const frame = new Uint8Array(36 + chunk.byteLength);
      frame.set(new TextEncoder().encode(item.id)); frame.set(new Uint8Array(chunk), 36);
      this.channel.send(frame.buffer); item.sent += chunk.byteLength;
      this.arm(item, 'tx', 30000); this.hooks.progress?.('tx', item.sent, item.size);
    }
    if (this.tx === item && !this.closed) {
      item.ended = true; this.emit('file-end', {id: item.id}); this.arm(item, 'tx', 30000);
    }
  }
  cancel(direction, reason = 'Transferência cancelada.') {
    if (this[direction]) {
      try { this.emit('file-cancel', {id: this[direction].id}); } catch { /* cleanup still required */ }
      this.finish(direction, reason);
    }
  }
  finish(direction, text) {
    if (this[direction]) clearTimeout(this[direction].timer);
    this[direction] = null; this.hooks.finished?.(direction); this.hooks.status?.(text);
  }
  fail(text) { this.hooks.status?.(text); this.close(); this.channel.close(); }
  close() {
    this.closed = true;
    this.finish('rx', 'Canal de arquivos encerrado.'); this.finish('tx', 'Canal de arquivos encerrado.');
    this.hooks.closed?.();
  }
}
if (typeof module !== 'undefined') module.exports = {LSNFileTransfer};
else globalThis.LSNFileTransfer = LSNFileTransfer;
