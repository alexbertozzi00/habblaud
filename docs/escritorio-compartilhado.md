# Escritório compartilhado numa VPS

Este guia explica como colocar os agentes do Claude Code de vários computadores (o seu e os dos seus amigos) **no
mesmo escritório**, com um Habblaud central numa VPS, e **por que** cada passo é do jeito que é. O funcionamento
interno está em [`server/README.md`](../server/README.md#escritório-compartilhado-relay).

## Como funciona

```
computador da Ana ───┐
computador do Bruno ─┼── HTTPS: POST /api/relay/push (token de cada um) ──> Habblaud central (VPS) ──> navegadores (com login)
seu computador ──────┘
```

- **Cada computador roda o Habblaud normal**, que continua mostrando o escritório local. Com duas variáveis a mais
  (`HABBLAUD_RELAY_URL` e `HABBLAUD_RELAY_TOKEN`), ele também manda o próprio escritório para a VPS.
- **A VPS roda um Habblaud no modo central** (`HABBLAUD_RELAY_HUB=1`). Ela não tem sessões do Claude: só junta o que
  recebe e mostra para quem abre o endereço no navegador e faz login.

**Por que mandar o escritório pronto, e não os arquivos das conversas?** Quem lê os transcripts do Claude Code é o
Habblaud de cada computador, que já sabe fazer isso. Os transcripts têm a conversa inteira (código, segredos,
arquivos lidos). O que sai do computador é só o que o escritório já mostra na tela: o nome e o visual do personagem, o
status, o título, as tarefas, os números e as últimas 8 atividades ("Editando App.tsx"). Ficam de fora os caminhos
das pastas (a sala vai só pelo nome do projeto), os pedidos de permissão e as respostas pendentes. Com
`HABBLAUD_RELAY_DETAILS=0`, também ficam de fora o detalhe das atividades (o comando completo, o caminho do arquivo) e
os comandos dos shells.

**Por que mandar o estado completo a cada vez, e não só o que mudou?** Assim um envio perdido (Wi-Fi caiu, VPS
reiniciou) não deixa nada torto: o próximo envio traz tudo de novo e a VPS acerta sozinha quem chegou e quem saiu.
Cada computador manda no máximo 1 envio por segundo quando algo muda e, parado, um a cada 15 s. Quem fica 60 s sem
mandar nada sai do escritório, porque o computador provavelmente desligou ou perdeu a rede.

## O que você precisa

- Uma VPS com Linux (os comandos abaixo são de Debian/Ubuntu), acesso `sudo` e **Node.js 22.12 ou mais novo**.
- Um domínio (ou subdomínio) seu. Neste guia ele se chama `escritorio.seudominio.com`.
- O [Caddy](https://caddyserver.com/docs/install) instalado na VPS.

## 1. DNS e firewall

Crie um registro **A** de `escritorio.seudominio.com` para o IP da VPS. No firewall, deixe abertas só as portas **80 e
443** (e a do SSH).

**Por quê:** o Caddy usa as portas 80 e 443 para tirar o certificado HTTPS (Let's Encrypt) e atender os navegadores e
os computadores dos amigos. As portas do Habblaud (4747 e 4748) ficam presas ao `127.0.0.1` e nunca aparecem na
internet. A 4747 é a porta local, que não pede login nenhum. A 4748 pede login, mas quem fala com a internet é o
Caddy, na frente dela.

## 2. Instalar o código

```bash
git clone -b escritorio-compartilhado https://github.com/alexbertozzi00/habblaud.git
cd habblaud
npm ci
npm run build
```

**Por quê:** o escritório compartilhado está neste fork, no branch `escritorio-compartilhado`; o Habblaud original
ainda não tem esse recurso. `npm ci` instala exatamente as versões do `package-lock.json`. O `npm run build` gera o
`dist/`, que é o que roda em produção (`npm start` e o serviço usam o `dist/`, não o código-fonte).

## 3. Cadastrar os amigos

Para cada pessoa (você também conta), escolha um id curto (letras minúsculas, números e hífen) e o nome que vai
aparecer:

```bash
npm run relay:member -- add ana "Ana"
npm run relay:member -- add bruno "Bruno"
npm run relay:member -- list
```

Cada `add` mostra o token daquela pessoa (`hbr_...`) **uma vez só**. Mande o token para ela por um canal privado.

**Por quê:**

- **Um token por pessoa** (e não um token só para todo mundo): a VPS sabe quem é quem (cada amigo vira uma conta com
  o nome dele e uma cor), e dá para tirar uma pessoa sem trocar o token de todas (`npm run relay:member -- remove ana`).
- **O token aparece uma vez só** porque a VPS guarda apenas o SHA-256 dele, em `~/.habblaud/relay-members.json`. Se
  alguém copiar esse arquivo, não consegue se passar por ninguém. Perdeu o token? `npm run relay:member -- rotate ana`
  gera outro, e o antigo para de valer na hora.
- **Não precisa reiniciar** o Habblaud depois de adicionar ou remover alguém: o servidor relê o arquivo quando ele
  muda.

## 4. Senha de quem abre o escritório no navegador

```bash
read -rs SENHA && printf %s "$SENHA" | npm run -s relay:member -- password; unset SENHA
```

Digite a senha (ela não aparece na tela) e tecle Enter. O comando mostra um texto `scrypt:15:8:1:...`: é o
`HABBLAUD_REMOTE_PASSWORD_HASH` do passo 5.

**Por quê:** o escritório mostra o que todo mundo está fazendo, então só entra quem tem a senha. A VPS guarda só o
hash (scrypt, caro de adivinhar por tentativa e erro), nunca a senha em texto. O `read -rs` evita que a senha fique no
histórico do shell. É um login só (um usuário e uma senha) para todos os amigos.

## 5. Variáveis do Habblaud

Crie o arquivo `/etc/habblaud.env`:

```ini
# Este Habblaud é o central do escritório compartilhado.
HABBLAUD_RELAY_HUB=1
# O domínio pelo qual o escritório é aberto.
HABBLAUD_ALLOWED_HOSTS=escritorio.seudominio.com
# Login de quem abre no navegador (o hash do passo 4).
HABBLAUD_REMOTE_USER=amigos
HABBLAUD_REMOTE_PASSWORD_HASH=scrypt:15:8:1:...
# A porta com login fica só no 127.0.0.1; o Caddy cuida do HTTPS na frente dela.
HABBLAUD_REMOTE_HOST=127.0.0.1
HABBLAUD_REMOTE_PORT=4748
HABBLAUD_REMOTE_INSECURE_HTTP=1
HABBLAUD_REMOTE_TRUST_PROXY=127.0.0.1
# Pelo navegador, só ver.
HABBLAUD_REMOTE_ALLOW=none
```

```bash
sudo chmod 600 /etc/habblaud.env
```

**Por que cada linha:**

| Variável | Por quê |
| --- | --- |
| `HABBLAUD_RELAY_HUB=1` | Liga a rota que recebe os escritórios (`POST /api/relay/push`). Também **desliga o Habblaud World** nesta máquina: o World só pode receber o escritório real de um computador, e o central mistura os agentes de vários. Mandar isso ao World viola os Termos de Uso dele ("Dados verdadeiros") e dá banimento da conta. Nos computadores dos amigos o World continua como sempre. |
| `HABBLAUD_ALLOWED_HOSTS` | O Habblaud recusa (403) qualquer domínio que não conheça. É a proteção contra *DNS rebinding*, em que um site malicioso aponta o próprio domínio para o seu servidor. O seu domínio precisa estar nessa lista. |
| `HABBLAUD_REMOTE_USER` e `HABBLAUD_REMOTE_PASSWORD_HASH` | Ligam a porta com login (a 4748). Sem elas, a única porta seria a 4747, que não pede senha nenhuma. |
| `HABBLAUD_REMOTE_HOST=127.0.0.1` | O padrão da porta com login é `0.0.0.0` (todas as interfaces). Aqui só o Caddy, na mesma máquina, precisa chegar nela. |
| `HABBLAUD_REMOTE_INSECURE_HTTP=1` | Sem certificado próprio, a porta com login se recusa a subir. Aqui o HTTPS é do Caddy, e o trecho sem criptografia vai só do Caddy até o Habblaud, dentro da própria VPS (`127.0.0.1`). |
| `HABBLAUD_REMOTE_TRUST_PROXY=127.0.0.1` | Para o Habblaud, todas as conexões vêm do Caddy. Com esta linha, ele lê o IP real de quem tenta logar (`X-Forwarded-For`), e o freio contra senhas erradas atrasa só o endereço que errou, não todo mundo. Também faz o cookie de login sair com `Secure`, porque o Caddy avisa que a conexão original era HTTPS. |
| `HABBLAUD_REMOTE_ALLOW=none` | Pelo navegador, só ver. O central não tem como aprovar permissões nem mandar mensagens aos agentes dos amigos (eles rodam em outros computadores), então não há o que liberar. |

**Por que um arquivo em `/etc`, e não o `.env`:** o `npm start` não lê o `.env` (quem lê é o Docker Compose). O
systemd lê este arquivo e passa as variáveis ao Habblaud. O `chmod 600` deixa o arquivo legível só pelo root, porque
ele tem o hash da senha.

## 6. Serviço do systemd

Crie `/etc/systemd/system/habblaud.service`. Troque `voce` pelo seu usuário e confira o caminho do node com
`which node`:

```ini
[Unit]
Description=Habblaud (central do escritório compartilhado)
After=network-online.target
Wants=network-online.target

[Service]
User=voce
WorkingDirectory=/home/voce/habblaud
EnvironmentFile=/etc/habblaud.env
ExecStart=/usr/bin/node dist/server/index.js
Restart=always
RestartSec=5

[Install]
WantedBy=multi-user.target
```

```bash
sudo systemctl daemon-reload
sudo systemctl enable --now habblaud
journalctl -u habblaud -f
```

No log, procure:

```
Escritório compartilhado: central ligado, 2 membro(s) em /home/voce/.habblaud/relay-members.json; salas por membro.
Habblaud World: desligado no central do escritório compartilhado (...)
Acesso remoto: ligado na porta 4748 (127.0.0.1), HTTP SEM criptografia (...), com login; libera: só ver.
```

O aviso "HTTP SEM criptografia" é esperado: o HTTPS fica com o Caddy (passo 7). O aviso "Nenhuma pasta do Claude Code
encontrada" também é esperado, porque a VPS não roda o Claude.

**Por quê:** o serviço sobe o Habblaud no boot e o reinicia se ele cair (`Restart=always`). Ele roda com o seu usuário,
e não como root, então os dados ficam em `~/.habblaud` desse usuário: membros, nomes dos personagens e a linha do
tempo.

## 7. Caddy (HTTPS)

Em `/etc/caddy/Caddyfile`:

```
escritorio.seudominio.com {
    reverse_proxy 127.0.0.1:4748
}
```

```bash
sudo systemctl reload caddy
```

Abra `https://escritorio.seudominio.com`: deve aparecer a tela de login.

**Por quê:** o Caddy tira e renova sozinho um certificado válido (Let's Encrypt). Com isso:

- o token dos amigos e a senha do navegador sempre viajam criptografados;
- os computadores dos amigos confiam no endereço sem instalar nada (com o certificado próprio do `remote:setup`, cada
  um precisaria do `ca.crt` em `HABBLAUD_RELAY_CA`);
- o proxy aponta para a **4748** (com login), nunca para a 4747 (sem login).

A rota que recebe os escritórios dos amigos passa pela mesma porta, mas não pede o login do navegador: quem manda é o
Habblaud de cada computador, e a credencial dele é o token.

## 8. Em cada computador (o seu também)

1. Instale o Habblaud **deste fork** (ele tem o envio; o original não tem):

   ```bash
   git clone -b escritorio-compartilhado https://github.com/alexbertozzi00/habblaud.git
   cd habblaud && npm ci && npm run build
   ```

   Quem já usa o Habblaud pode só trocar o remote para o fork e mudar para o branch.

2. Defina as duas variáveis:

   ```bash
   HABBLAUD_RELAY_URL=https://escritorio.seudominio.com
   HABBLAUD_RELAY_TOKEN=hbr_...            # o token daquela pessoa (passo 3)
   ```

   - **Node** (`npm start`): exporte as duas no shell antes de rodar.
   - **Serviço no Linux/WSL** (`npm run service:install`): rode `systemctl --user edit habblaud`, escreva
     `[Service]` e, embaixo, uma linha `Environment=HABBLAUD_RELAY_URL=...` e outra `Environment=HABBLAUD_RELAY_TOKEN=...`;
     depois `systemctl --user restart habblaud`. O `edit` grava um arquivo à parte (*drop-in*), que continua valendo
     mesmo se o `service:install` regravar a unit.
   - **Docker** (`npm run docker:up`): ponha as duas no `.env`. O `docker-compose.yml` já repassa ao container.
   - Opcional: `HABBLAUD_RELAY_DETAILS=0` para mandar só o texto curto das atividades, sem comandos nem caminhos.

3. Rode o Habblaud. No log de cada computador deve aparecer:

   ```
   Escritório compartilhado: mandando este escritório para https://escritorio.seudominio.com.
   Escritório compartilhado: conectado a https://escritorio.seudominio.com (N agente(s)).
   ```

**Por que o Habblaud inteiro, e não um programa menor só para enviar?** O que transforma os arquivos do Claude Code em
"Marina está editando App.tsx" é justamente o Habblaud. Reaproveitá-lo garante que o escritório da VPS mostre o mesmo
que o escritório local, e cada pessoa continua com o escritório dela em `http://localhost:4747`, inclusive o terminal e
as aprovações, que só funcionam no próprio computador.

**Por que `https://`?** O token vai em cada envio. Com `http://`, qualquer um no caminho poderia copiá-lo e mandar
agentes falsos em nome da pessoa. Por isso o Habblaud se recusa a enviar por `http://`, a não ser para o próprio
computador (`127.0.0.1`) ou com `HABBLAUD_RELAY_INSECURE=1` numa rede já criptografada, como a do Tailscale.

## No escritório

- Cada pessoa aparece como uma **conta**, com o nome cadastrado e uma cor.
- Cada agente chega com o **mesmo nome e visual** do escritório de origem, a não ser que o nome já esteja em uso por
  outra pessoa. Aí ele ganha outro nome.
- As salas são **"projeto · Pessoa"**: dois amigos com um projeto chamado `api` ficam em salas diferentes. Se vocês
  trabalham juntos nos mesmos repositórios e preferem dividir a sala, ponha `HABBLAUD_RELAY_ROOMS=project` em
  `/etc/habblaud.env` (todo mundo num projeto de mesmo nome cai na mesma sala) e reinicie o serviço.
- Avisos como "✋ Marina precisa de você" aparecem para todos, mas **só quem roda o agente** consegue responder, no
  próprio computador.

## Atualizar

Na VPS e em cada computador:

```bash
git pull && npm ci && npm run build
sudo systemctl restart habblaud     # na VPS
```

**Por quê:** o serviço roda o `dist/`, então sem o `npm run build` a versão nova não entra. O formato do envio tem
versão (`v: 1`): se um dia mudar, a VPS recusa o envio antigo com uma mensagem clara, em vez de mostrar dados errados.

## Problemas comuns

| Sintoma | Causa provável | O que fazer |
| --- | --- | --- |
| Navegador ou amigo recebe **403 "Host não permitido"** | O domínio não está em `HABBLAUD_ALLOWED_HOSTS` | Corrija `/etc/habblaud.env` e `sudo systemctl restart habblaud` |
| Amigo vê **"o central respondeu 401"** | Token errado, ou a pessoa foi removida | `npm run relay:member -- list` na VPS; se preciso, `rotate <id>` e mande o token novo |
| Amigo vê **"o central respondeu 400"** | Versões diferentes do Habblaud entre o computador e a VPS | Atualize os dois (seção acima); a mensagem diz qual campo foi recusado |
| Amigo vê **"escritório compartilhado desligado: ..."** ao iniciar | Variável faltando ou URL com `http://` ou com caminho | Use só a origem: `https://escritorio.seudominio.com`, sem `/` no fim |
| Amigo vê **"self-signed certificate"** ou **"unable to verify"** | Central sem certificado público (sem o Caddy) | Use o Caddy, ou aponte `HABBLAUD_RELAY_CA` para o `ca.crt` do central |
| **502** do Caddy | O Habblaud não está rodando, ou está em outra porta | `journalctl -u habblaud -e`; confira `HABBLAUD_REMOTE_PORT=4748` |
| O agente de alguém **some sozinho** | Aquele computador ficou 60 s sem enviar (dormiu, perdeu a rede) | Volta sozinho no próximo envio; `HABBLAUD_RELAY_TTL` (em segundos) aumenta a espera |
| A porta com login **não sobe** ("acesso remoto desligado: ...") | Falta usuário, hash ou `HABBLAUD_REMOTE_INSECURE_HTTP=1` | A mensagem no log diz o que falta |

## Limites de hoje

- Um login só para todos que abrem o escritório no navegador.
- Pela VPS não dá para ver o terminal, mandar mensagens nem aprovar permissões dos agentes dos outros: essas coisas
  agem no computador de cada um e só funcionam no escritório local dele.
- O uso do plano (5h e semanal) de cada pessoa não é compartilhado.
