// npm run relay:member — membros do escritório compartilhado, no Habblaud central (HABBLAUD_RELAY_HUB=1).
//
//   npm run relay:member -- add <id> ["Nome"]   cria o membro e mostra o token (uma vez só)
//   npm run relay:member -- rotate <id>         troca o token (o antigo para de valer na hora)
//   npm run relay:member -- remove <id>         tira o membro (os agentes dele saem em até HABBLAUD_RELAY_TTL)
//   npm run relay:member -- list                lista os membros
//   npm run relay:member -- password            lê uma senha da entrada padrão e mostra o hash para o
//                                               HABBLAUD_REMOTE_PASSWORD_HASH (login de quem abre o central no navegador)
//
// O arquivo é <HABBLAUD_DATA_DIR ou ~/.habblaud>/relay-members.json (ou HABBLAUD_RELAY_MEMBERS_FILE) e guarda só o
// SHA-256 de cada token. O servidor relê o arquivo sozinho: não precisa reiniciar.
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { hashPassword } from '../server/remote/password';
import { hashRelayToken, MEMBER_ID_RE, newRelayToken, parseMembers, serializeMembers, type RelayMember } from '../server/relay/members';
import { tr } from '../shared/i18n';

export function membersFile(env: NodeJS.ProcessEnv = process.env): string {
  const explicit = env.HABBLAUD_RELAY_MEMBERS_FILE?.trim();
  if (explicit) return resolve(explicit);
  const data = env.HABBLAUD_DATA_DIR?.trim() || join(env.HOME || homedir(), '.habblaud');
  return join(resolve(data), 'relay-members.json');
}

function load(file: string): RelayMember[] {
  return existsSync(file) ? parseMembers(readFileSync(file, 'utf8')) : [];
}

function save(file: string, members: readonly RelayMember[]): void {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, serializeMembers(members), { mode: 0o600 });
  try {
    chmodSync(file, 0o600);
  } catch {
    // Windows: sem modo de arquivo POSIX
  }
}

export function run(argv: string[], env: NodeJS.ProcessEnv = process.env, out: (s: string) => void = (s) => console.log(s)): number {
  const [cmd, id, ...rest] = argv;
  const file = membersFile(env);
  const members = load(file);
  const need = () => {
    if (!id || !MEMBER_ID_RE.test(id)) {
      out(tr('Id inválido: use letras minúsculas, números e hífen (ex.: ana).'));
      return false;
    }
    return true;
  };
  const showToken = (m: RelayMember, token: string) => {
    out(tr('Token de {0} (aparece só agora; mande para a pessoa por um canal privado):', [m.name]));
    out('');
    out(`  HABBLAUD_RELAY_TOKEN=${token}`);
    out('');
    out(tr('No computador dela, junto com HABBLAUD_RELAY_URL=https://<endereço do central>.'));
  };
  switch (cmd) {
    case 'add': {
      if (!need()) return 1;
      if (members.some((m) => m.id === id)) {
        out(tr('{0} já é membro (use rotate para trocar o token).', [id]));
        return 1;
      }
      const token = newRelayToken();
      const name = rest.join(' ').trim().slice(0, 40) || id;
      const m: RelayMember = { id, name, tokenSha256: hashRelayToken(token) };
      save(file, [...members, m]);
      out(tr('Membro {0} ({1}) adicionado em {2}.', [id, name, file]));
      showToken(m, token);
      return 0;
    }
    case 'rotate': {
      if (!need()) return 1;
      const m = members.find((x) => x.id === id);
      if (!m) {
        out(tr('{0} não é membro.', [id]));
        return 1;
      }
      const token = newRelayToken();
      m.tokenSha256 = hashRelayToken(token);
      save(file, members);
      showToken(m, token);
      return 0;
    }
    case 'remove': {
      if (!need()) return 1;
      if (!members.some((m) => m.id === id)) {
        out(tr('{0} não é membro.', [id]));
        return 1;
      }
      save(
        file,
        members.filter((m) => m.id !== id),
      );
      out(tr('{0} removido.', [id]));
      return 0;
    }
    case 'list':
    case undefined: {
      if (!members.length) out(tr('Nenhum membro em {0}.', [file]));
      for (const m of members) out(`  ${m.id}  ${m.name}`);
      return 0;
    }
    default:
      out(tr('Uso: npm run relay:member -- add <id> ["Nome"] | rotate <id> | remove <id> | list | password'));
      return 1;
  }
}

/** Hash scrypt (o mesmo do npm run remote:setup) da senha lida da entrada padrão; só a primeira linha vale. */
export async function passwordHash(input: string): Promise<string | undefined> {
  const password = input.split(/\r?\n/)[0];
  return password ? hashPassword(password) : undefined;
}

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const c of process.stdin) chunks.push(c as Buffer);
  return Buffer.concat(chunks).toString('utf8');
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const argv = process.argv.slice(2);
  if (argv[0] === 'password') {
    if (process.stdin.isTTY) console.error(tr('Digite a senha e tecle Enter (ela aparece na tela; prefira: read -rs S && printf %s "$S" | npm run -s relay:member -- password).'));
    const hash = await passwordHash(await readStdin());
    if (hash) console.log(hash);
    else {
      console.error(tr('Senha vazia.'));
      process.exitCode = 1;
    }
  } else process.exitCode = run(argv);
}
