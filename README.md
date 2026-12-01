# LSNDesk

Acesso remoto consentido para **Linux e Windows**, com vídeo WebRTC, controle nativo de mouse/teclado e transferência bidirecional de arquivos. Versão 0.2, ainda em desenvolvimento.

## Executar

Requer Python 3.10+ e navegador desktop com compartilhamento de tela e WebRTC.

```sh
python3 -m venv .venv
source .venv/bin/activate
pip install -e '.[agent]'
lsndesk
```

No Windows (PowerShell), use `python -m venv .venv`, `.venv\Scripts\Activate.ps1` e `pip install -e ".[agent]"`. O comando `lsndesk` é igual.

Abra http://localhost:8765. Para visualizar e transferir arquivos sem controle nativo, basta instalar com `pip install -e .`.

1. No computador que será acessado, clique em **Selecionar tela** e selecione um monitor inteiro.
2. Envie o código de 12 caracteres à outra pessoa. Ela informa o código no mesmo servidor e solicita a conexão.
3. O emissor aprova a visualização. Essa aprovação, sozinha, não autoriza mouse e teclado.

## Mouse e teclado

O agente deve rodar **no computador que compartilha a tela**, dentro da sessão gráfica do usuário, sem root/administrador. Ele se conecta ao servidor por uma conexão de saída; nenhuma porta adicional é aberta no desktop.

1. Na sessão do emissor, abra **Configurar mouse e teclado**. A interface mostra o comando com a URL e o código corretos:

   ```sh
   lsndesk-agent --server http://localhost:8765 --code CODIGO_DA_SESSAO
   ```

2. Copie o **segredo do agente** e cole no prompt do terminal. O segredo é exclusivo da sessão, não aparece na linha de comando e não é enviado ao visitante. Não compartilhe esse segredo.
3. No Wayland, aceite o diálogo do portal e selecione o **mesmo monitor** que compartilhou no navegador. No Windows/X11, compartilhe o **monitor principal**.
4. O emissor confirma a correspondência do monitor e clica em **Permitir controle**. O visitante também pode enviar uma solicitação pelo botão **Solicitar controle**.
5. O visitante clica na imagem para usar mouse e teclado: movimento, botões esquerdo/meio/direito, arraste, roda e teclas comuns. **Esc** libera as entradas e o foco local; **Enviar Esc remoto** envia Escape ao computador acessado.
6. O emissor pode clicar em **Revogar controle**, parar o compartilhamento ou encerrar o agente com **Ctrl+C**.

Perda de foco e ocultação da aba liberam entradas do visitante. Revogação e desconexão também liberam teclas e botões mantidos pelo agente; um watchdog tenta liberá-los após três segundos sem atividade/heartbeat do visitante. Uma nova pessoa conectada sempre precisa de nova autorização de controle.

### Backends nativos

- **Windows e Linux/X11:** PyAutoGUI, somente o monitor principal. O failsafe do PyAutoGUI permanece ativo: mover o ponteiro para um canto do monitor interrompe o agente na próxima operação. Entradas rastreadas são liberadas no encerramento.
- **Linux/Wayland:** portal `org.freedesktop.portal.RemoteDesktop` via D-Bus, com seleção de monitor pelo ScreenCast. Exige um backend do portal que implemente RemoteDesktop e os métodos `Notify*`; captura de tela funcionando, por si só, não garante que o compositor suporte entrada remota. Não há fallback silencioso por XWayland nem uso de `/dev/uinput` como root.
- Layouts especiais (por exemplo, acentos/ABNT2), IME, teclas de mídia, atalhos interceptados pelo navegador e telas privilegiadas/UAC precisam de trabalho adicional. Não há envio de Ctrl+Alt+Del nem controle de área de trabalho segura.
- O mapeamento da imagem depende de selecionar o monitor correto. Janelas e abas não permitem habilitar controle quando o navegador informa esse tipo de captura; não há calibração automática entre monitores.

Implementação baseada nas APIs oficiais do [RemoteDesktop portal](https://flatpak.github.io/xdg-desktop-portal/docs/doc-org.freedesktop.portal.RemoteDesktop.html), [ScreenCast](https://flatpak.github.io/xdg-desktop-portal/docs/doc-org.freedesktop.portal.ScreenCast.html) e [PyAutoGUI](https://pyautogui.readthedocs.io/en/latest/).

## Transferência de arquivos

Disponível nos dois sentidos após a conexão WebRTC, sem precisar do agente. Abra **Arquivos** na barra da sessão:

1. Escolha um arquivo e clique em **Enviar arquivo**.
2. O destinatário vê o nome e tamanho e escolhe **Aceitar arquivo** ou **Recusar**.
3. Ao terminar, o destinatário clica em **Salvar arquivo recebido** para baixar pelo navegador.

Limite de **100 MiB por arquivo**, com um envio e um recebimento simultâneos por dispositivo. Há progresso e cancelamento nos dois lados. Arquivos vazios também são aceitos. O protocolo usa blocos de 16 KiB, controle do buffer de saída, limites de tamanho, expiração e verificação do total recebido; arquivos incompletos não são oferecidos para salvar. Arquivos recebidos ficam em memória até salvar, aceitar o próximo ou encerrar a sessão. Salve antes de aceitar outro. Não há escrita automática no disco, abertura automática, retomada nem gravação de arquivos no servidor.

## Dois computadores / HTTPS

Ambos os navegadores e o agente usam a mesma instância do servidor. Fora de localhost, HTTPS e certificado confiável são obrigatórios:

```sh
lsndesk --host 0.0.0.0 --port 8765 --cert certificado.pem --key chave.pem
lsndesk-agent --server https://NOME-DO-SERVIDOR:8765 --code CODIGO_DA_SESSAO
```

Para uma CA privada confiável no navegador, o agente aceita `--ca caminho/ca.pem`. A validação TLS não é desabilitada. O nome do servidor deve corresponder ao certificado. Autorize a porta no firewall da rede de teste.

Vídeo e arquivos trafegam no WebRTC criptografado. Mouse e teclado passam pelo servidor até o agente, protegidos por TLS em rede: **o operador do servidor precisa ser confiável**, pois pode observar esses eventos. Sem serviço STUN/TURN configurado, teste primeiro na mesma rede; NAT, firewalls e isolamento de Wi-Fi podem impedir o WebRTC entre dispositivos. Esta versão ainda não foi endurecida para publicação aberta na internet.

## Validação

```sh
python -m unittest discover -s tests -v
node tests/transfer.test.cjs
node tests/controls.test.cjs
node --check lsndesk/static/app.js
node --check lsndesk/static/transfer.js
```

Os testes cobrem sinalização, aprovação, pareamento do agente, bloqueio de entrada sem consentimento, validação de eventos, revogação, liberação de teclas e protocolo de arquivos. Os testes do agente usam um backend falso, sem injetar entradas reais no desktop.

Para verificar o fluxo no navegador sem capturar o desktop:

```sh
python tests/browser_fixture.py
```

Abra duas abas em http://localhost:8767/fixture. A captura é substituída por um canvas animado; o botão **Selecionar arquivo de teste** fornece um arquivo sintético. Esse servidor de testes não faz parte das rotas de produção. Foi verificada uma transferência real pelo canal WebRTC entre duas abas com esse cenário; a integração nativa ainda exige validação em máquinas reais Windows, X11 e Wayland.

## Limites atuais

Código de ingresso aleatório com 48 bits, válido por 10 minutos, com um visitante por sessão. Sessões somente em memória, sem persistência ou acesso não assistido. Ainda faltam áudio, clipboard compartilhado, autenticação de usuários/dispositivos, TURN, reconexão automática, instaladores e testes reais por plataforma. O aplicativo não grava vídeo, mas quem visualiza pode gravar por meios externos.

## Interface

A tela inicial separa conectar e compartilhar, sem navegação lateral permanente. O código só aparece depois da seleção da tela. O campo de conexão aceita códigos colados com separadores, organiza os grupos e permite enviar com Enter; erros ficam junto ao campo.

Durante a sessão, a imagem ocupa a área principal. A barra mantém o estado da permissão e as ações Controle, Arquivos, Tela cheia e Encerrar. Quem compartilha vê Revogar controle enquanto a permissão está ativa. O contorno azul indica que a imagem está capturando a entrada local; abrir painéis ou diálogos libera as teclas remotas.

O sistema visual usa neutros quentes, azul `#245DD8` para ações principais e estados ativos, escala de espaçamento de 4 px e fontes Inter hospedadas pelo aplicativo. Códigos usam a fonte monoespaçada do sistema. Há layout responsivo, foco visível e respeito à preferência de movimento reduzido. As licenças da Inter acompanham os arquivos em `lsndesk/static/fonts`.
