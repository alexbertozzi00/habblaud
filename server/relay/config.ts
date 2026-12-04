// Configuração do escritório compartilhado (relay), a partir das variáveis de ambiente (ver server/README.md):
//
// Central (a VPS):       HABBLAUD_RELAY_HUB=1, HABBLAUD_RELAY_MEMBERS_FILE, HABBLAUD_RELAY_ROOMS, HABBLAUD_RELAY_TTL
// Cada computador:       HABBLAUD_RELAY_URL, HABBLAUD_RELAY_TOKEN(_FILE), HABBLAUD_RELAY_CA, HABBLAUD_RELAY_DETAILS,
//                        HABBLAUD_RELAY_INSECURE
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { tr } from '../../shared/i18n';
import { DEFAULT_RELAY_TTL_S, type RelayRoomMode } from './source';
import type { RelayUplinkConfig } from './uplink';

export interface RelayHubConfig {
  membersFile: string;
  rooms: RelayRoomMode;
  ttlS: number;
}

export interface RelayConfig {
  /** Este Habblaud é o central: recebe os escritórios dos membros. */
  hub?: RelayHubConfig;
  /** Este Habblaud manda o próprio escritório para um central. */
  uplink?: RelayUplinkConfig;
  /** Problemas da configuração (vão para o log ao iniciar). */
  warnings: string[];
}

const truthy = (v: string | undefined) => !!v && /^(1|true|yes|sim|on)$/i.test(v.trim());
const falsy = (v: string | undefined) => !!v && /^(0|false|no|nao|não|off)$/i.test(v.trim());
const LOOPBACK = new Set(['127.0.0.1', 'localhost', '[::1]', '::1']);

function expand(path: string, env: NodeJS.ProcessEnv): string {
  return path === '~' || path.startsWith('~/') ? join(env.HOME || homedir(), path.slice(1)) : resolve(path);
}

export function parseRelayConfig(env: NodeJS.ProcessEnv, dataDir: string, read: (path: string) => Buffer = (p) => readFileSync(p)): RelayConfig {
  const out: RelayConfig = { warnings: [] };

  if (truthy(env.HABBLAUD_RELAY_HUB)) {
    const roomsRaw = env.HABBLAUD_RELAY_ROOMS?.trim().toLowerCase();
    let rooms: RelayRoomMode = 'member';
    if (roomsRaw === 'project') rooms = 'project';
    else if (roomsRaw && roomsRaw !== 'member') out.warnings.push(tr('HABBLAUD_RELAY_ROOMS={0} não é reconhecido (use member ou project): fica member', [roomsRaw]));
    const ttl = Number.parseInt(env.HABBLAUD_RELAY_TTL?.trim() ?? '', 10);
    out.hub = {
      membersFile: env.HABBLAUD_RELAY_MEMBERS_FILE?.trim() ? expand(env.HABBLAUD_RELAY_MEMBERS_FILE.trim(), env) : join(dataDir, 'relay-members.json'),
      rooms,
      ttlS: Number.isInteger(ttl) && ttl >= 10 && ttl <= 3600 ? ttl : DEFAULT_RELAY_TTL_S,
    };
  }

  const rawUrl = env.HABBLAUD_RELAY_URL?.trim();
  if (rawUrl) {
    const off = (why: string) => out.warnings.push(tr('escritório compartilhado desligado: {0}', [why]));
    let url: URL | undefined;
    try {
      url = new URL(rawUrl);
    } catch {
      off(tr('HABBLAUD_RELAY_URL não é uma URL'));
    }
    if (url) {
      const local = LOOPBACK.has(url.hostname);
      if (url.protocol !== 'https:' && url.protocol !== 'http:') off(tr('HABBLAUD_RELAY_URL precisa começar com https://'));
      else if (url.protocol === 'http:' && !local && !truthy(env.HABBLAUD_RELAY_INSECURE)) {
        off(tr('HABBLAUD_RELAY_URL com http:// mandaria o token sem criptografia; use https:// (ou HABBLAUD_RELAY_INSECURE=1 numa rede privada, como a do Tailscale)'));
      } else if (url.username || url.password || url.search || url.hash || (url.pathname !== '/' && url.pathname !== '')) {
        off(tr('HABBLAUD_RELAY_URL deve ter só o endereço do central (sem caminho, usuário ou parâmetros)'));
      } else {
        let token = env.HABBLAUD_RELAY_TOKEN?.trim();
        let ca: Buffer | undefined;
        let ok = true;
        const tokenFile = env.HABBLAUD_RELAY_TOKEN_FILE?.trim();
        if (tokenFile) {
          try {
            token = read(expand(tokenFile, env)).toString('utf8').trim();
          } catch (err) {
            ok = false;
            off(tr('HABBLAUD_RELAY_TOKEN_FILE não pôde ser lido ({0})', [(err as NodeJS.ErrnoException).code ?? String(err)]));
          }
        }
        const caFile = env.HABBLAUD_RELAY_CA?.trim();
        if (ok && caFile) {
          try {
            ca = read(expand(caFile, env));
          } catch (err) {
            ok = false;
            off(tr('HABBLAUD_RELAY_CA não pôde ser lido ({0})', [(err as NodeJS.ErrnoException).code ?? String(err)]));
          }
        }
        if (ok && !token) off(tr('falta o HABBLAUD_RELAY_TOKEN (gerado no central com npm run relay:member -- add)'));
        else if (ok && token) {
          out.uplink = { url: url.origin, token, details: !falsy(env.HABBLAUD_RELAY_DETAILS), ...(ca ? { ca } : {}) };
        }
      }
    }
  }
  return out;
}
