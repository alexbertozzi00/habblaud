// npm run relay:member — membros do escritório compartilhado, no Habblaud central (HABBLAUD_RELAY_HUB=1).
//
//   npm run relay:member -- add <id> ["Nome"]   cria o membro e mostra o token (uma vez só)
//   npm run relay:member -- rotate <id>         troca o token (o antigo para de valer na hora)
//   npm run relay:member -- remove <id>         tira o membro (os agentes dele saem em até HABBLAUD_RELAY_TTL)
//   npm run relay:member -- list                lista os membros
//
// O arquivo é <HABBLAUD_DATA_DIR ou ~/.habblaud>/relay-members.json (ou HABBLAUD_RELAY_MEMBERS_FILE) e guarda só o
// SHA-256 de cada token. O servidor relê o arquivo sozinho: não precisa reiniciar.
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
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
      out(tr('Uso: npm run relay:member -- add <id> ["Nome"] | rotate <id> | remove <id> | list'));
      return 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  process.exitCode = run(process.argv.slice(2));
}
