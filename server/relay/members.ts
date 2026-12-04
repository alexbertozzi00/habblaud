// Membros do escritório compartilhado (relay): quem pode mandar o próprio escritório para este Habblaud central.
//
// Arquivo <dataDir>/relay-members.json (ou HABBLAUD_RELAY_MEMBERS_FILE), gerenciado por `npm run relay:member`:
//   {"members": [{"id": "ana", "name": "Ana", "tokenSha256": "<hex>"}]}
// Só o SHA-256 do token fica gravado: o token (32 bytes aleatórios) aparece uma vez, ao adicionar o membro, e vai para
// o computador dele (HABBLAUD_RELAY_TOKEN). O arquivo é relido quando muda, sem reiniciar o servidor.
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';
import { errMsg, log } from '../log';
import { tr } from '../../shared/i18n';

export interface RelayMember {
  /** Slug: letras minúsculas, números e hífen. Vira o id da conta no escritório. */
  id: string;
  /** Nome exibido. */
  name: string;
  tokenSha256: string;
}

export const MEMBER_ID_RE = /^[a-z0-9][a-z0-9-]{0,31}$/;
const HASH_RE = /^[0-9a-f]{64}$/;
const TOKEN_PREFIX = 'hbr_';
/** Intervalo mínimo entre duas conferências do arquivo. */
const RECHECK_MS = 5_000;

export function newRelayToken(): string {
  return `${TOKEN_PREFIX}${randomBytes(32).toString('base64url')}`;
}

export function hashRelayToken(token: string): string {
  return createHash('sha256').update(token.trim(), 'utf8').digest('hex');
}

/** Lê a lista; entradas inválidas são puladas (com aviso). Lança se o arquivo existe e não é JSON. */
export function parseMembers(raw: string): RelayMember[] {
  const j = JSON.parse(raw) as { members?: unknown };
  const list = Array.isArray(j?.members) ? j.members : [];
  const out: RelayMember[] = [];
  const ids = new Set<string>();
  for (const m of list) {
    const r = m && typeof m === 'object' ? (m as Record<string, unknown>) : {};
    const id = typeof r.id === 'string' ? r.id.trim() : '';
    const hash = typeof r.tokenSha256 === 'string' ? r.tokenSha256.trim().toLowerCase() : '';
    if (!MEMBER_ID_RE.test(id) || !HASH_RE.test(hash) || ids.has(id)) {
      log.warnOnce(`relay-member-bad:${id}`, tr('Escritório compartilhado: membro inválido ignorado em relay-members.json ({0}).', [id || '?']));
      continue;
    }
    ids.add(id);
    const name = typeof r.name === 'string' && r.name.trim() ? r.name.trim().slice(0, 40) : id;
    out.push({ id, name, tokenSha256: hash });
  }
  return out;
}

export function serializeMembers(members: readonly RelayMember[]): string {
  return `${JSON.stringify({ members }, null, 2)}\n`;
}

/** Os membros do arquivo, relidos quando ele muda. */
export class RelayMembers {
  private list: RelayMember[] = [];
  private mtimeMs = -1;
  private checkedAt = -Infinity;

  constructor(
    private readonly file: string,
    private readonly now: () => number = Date.now,
  ) {
    this.reload(true);
  }

  all(): readonly RelayMember[] {
    this.reload();
    return this.list;
  }

  /** O membro dono do token, em tempo constante por membro; undefined = token desconhecido. */
  authenticate(token: string | undefined): RelayMember | undefined {
    if (!token) return undefined;
    const given = Buffer.from(hashRelayToken(token), 'hex');
    let found: RelayMember | undefined;
    for (const m of this.all()) {
      const stored = Buffer.from(m.tokenSha256, 'hex');
      if (stored.length === given.length && timingSafeEqual(stored, given) && !found) found = m;
    }
    return found;
  }

  private reload(force = false): void {
    const now = this.now();
    if (!force && now - this.checkedAt < RECHECK_MS) return;
    this.checkedAt = now;
    let mtime: number;
    try {
      mtime = statSync(this.file).mtimeMs;
    } catch {
      if (this.list.length || this.mtimeMs !== 0) log.warnOnce(`relay-members-missing:${this.file}`, tr('Escritório compartilhado: sem membros ({0} não existe). Adicione com npm run relay:member -- add <id> "<Nome>".', [this.file]));
      this.list = [];
      this.mtimeMs = 0;
      return;
    }
    if (mtime === this.mtimeMs) return;
    try {
      this.list = parseMembers(readFileSync(this.file, 'utf8'));
      this.mtimeMs = mtime;
    } catch (err) {
      log.warnOnce(`relay-members-read:${errMsg(err)}`, tr('Escritório compartilhado: não consegui ler {0} ({1}); fico com a lista anterior.', [this.file, errMsg(err)]));
    }
  }
}
