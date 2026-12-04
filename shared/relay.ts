// Escritório compartilhado (relay): cada computador manda o estado do próprio escritório para um Habblaud central (por
// exemplo numa VPS), que junta os agentes de todos num escritório só.
//
//   computador da Ana ──POST /api/relay/push──┐
//   computador do Bruno ──POST /api/relay/push──┼──> Habblaud central (HABBLAUD_RELAY_HUB=1) ──> navegadores
//   computador da Carla ──POST /api/relay/push──┘
//
// Cada envio leva o estado COMPLETO dos agentes daquele computador (não um diff): o central reconcilia com o que já
// tinha (quem chegou, quem saiu, atividades novas) e um envio perdido não deixa nada torto. O pacote sai só do que o
// escritório local já mostra (AgentInfo), sem caminhos de pasta: a sala vai só pelo nome do projeto.
//
// Este arquivo tem o formato do pacote, quem o monta (lado de quem envia) e quem o valida (lado do central).
import type { Activity, ActivityKind, AgentInfo, AgentStats, AgentStatus, Provider, ShellJob, TaskItem, TaskStatus } from './types';
import { parseAppearanceParts, parseSeed, type AppearanceParts } from './appearance';
import { tr } from './i18n';

export const RELAY_VERSION = 1;
/** Rota do central que recebe os pacotes. */
export const RELAY_PUSH_PATH = '/api/relay/push';

/** Limites do pacote (o central recusa o que passar). */
export const RELAY_MAX_AGENTS = 200;
export const RELAY_MAX_RECENT = 8;
export const RELAY_MAX_TASKS = 50;
export const RELAY_MAX_SHELLS = 20;
/** Corpo máximo de um envio, em bytes. */
export const RELAY_MAX_BODY = 1024 * 1024;

/** Um agente como sai do computador de quem envia. */
export interface RelayAgent {
  /** Id local (AgentInfo.id); o central prefixa com o membro. */
  id: string;
  kind: 'main' | 'sub';
  /** Subagente: id local do pai. */
  parentId?: string;
  provider?: Provider;
  /** Nome da sala (do projeto) no escritório de quem envia. Nunca o caminho. */
  room: string;
  name: string;
  look: 'f' | 'm';
  seed: number;
  parts?: AppearanceParts;
  role: string;
  title?: string;
  sessionId: string;
  status: AgentStatus;
  waitingFor?: string;
  activity?: Activity;
  /** Últimas atividades, da mais antiga para a mais recente. */
  recent: Activity[];
  tasks: TaskItem[];
  shells?: ShellJob[];
  model?: string;
  gitBranch?: string;
  startedAt: number;
  lastEventAt: number;
  stats: AgentStats;
  background?: boolean;
}

export interface RelayPacket {
  v: typeof RELAY_VERSION;
  /** Versão do Habblaud de quem envia (só informativo). */
  version?: string;
  agents: RelayAgent[];
}

// ------------------------------------------------------------------ montar (quem envia)

export interface RelayBuildOptions {
  /** Nome da sala do agente (Office.roomName). */
  roomName: (roomId: string) => string;
  /** Leva os detalhes das atividades (comando, caminho...) e os comandos dos shells; false = só o texto curto. */
  details: boolean;
  /** Agente que não sai do computador (ex.: os do demo). */
  skip?: (a: AgentInfo) => boolean;
}

function slimActivity(a: Activity, details: boolean): Activity {
  const out: Activity = { id: a.id, kind: a.kind, icon: a.icon, text: a.text, at: a.at };
  if (details && a.detail) out.detail = a.detail;
  if (a.tool) out.tool = a.tool;
  if (a.durationMs !== undefined) out.durationMs = a.durationMs;
  if (a.error) out.error = true;
  return out;
}

/** O pacote do escritório local. Pedidos de permissão, respostas pendentes e perguntas não saem do computador. */
export function buildRelayPacket(agents: readonly AgentInfo[], opts: RelayBuildOptions, version?: string): RelayPacket {
  const list: RelayAgent[] = [];
  const included = new Set<string>();
  // Principais antes dos subagentes: o central precisa do pai para pôr o subagente na sala.
  const ordered = [...agents].sort((a, b) => (a.kind === b.kind ? 0 : a.kind === 'main' ? -1 : 1));
  for (const a of ordered) {
    if (opts.skip?.(a)) continue;
    if (a.kind === 'sub' && (!a.parentId || !included.has(a.parentId))) continue;
    if (list.length >= RELAY_MAX_AGENTS) break;
    included.add(a.id);
    const r: RelayAgent = {
      id: a.id,
      kind: a.kind,
      room: opts.roomName(a.roomId),
      name: a.name,
      look: a.look,
      seed: a.seed,
      role: a.role,
      sessionId: a.sessionId,
      status: a.status,
      recent: a.recent.slice(-RELAY_MAX_RECENT).map((x) => slimActivity(x, opts.details)),
      tasks: a.tasks.slice(0, RELAY_MAX_TASKS).map((t) => ({ id: t.id, title: t.title, status: t.status, ...(t.activeForm ? { activeForm: t.activeForm } : {}) })),
      startedAt: a.startedAt,
      lastEventAt: a.lastEventAt,
      stats: { ...a.stats },
    };
    if (a.parentId) r.parentId = a.parentId;
    if (a.provider) r.provider = a.provider;
    if (a.parts) r.parts = { ...a.parts };
    if (a.title) r.title = a.title;
    if (a.waitingFor) r.waitingFor = a.waitingFor;
    if (a.activity) r.activity = slimActivity(a.activity, opts.details);
    if (a.shells?.length) {
      r.shells = a.shells.slice(0, RELAY_MAX_SHELLS).map((j) => {
        const s: ShellJob = { id: j.id, label: j.label, startedAt: j.startedAt, background: j.background, kind: j.kind };
        if (opts.details && j.command) s.command = j.command;
        return s;
      });
    }
    if (a.model) r.model = a.model;
    if (a.gitBranch) r.gitBranch = a.gitBranch;
    if (a.background) r.background = true;
    list.push(r);
  }
  const packet: RelayPacket = { v: RELAY_VERSION, agents: list };
  if (version) packet.version = version;
  return packet;
}

// ------------------------------------------------------------------ validar (o central)

type Rec = Record<string, unknown>;

export class RelayPacketError extends Error {}

const STATUSES: readonly AgentStatus[] = ['working', 'waiting', 'idle', 'shell', 'done', 'offline'];
const PROVIDERS: readonly Provider[] = ['claude', 'codex', 'opencode', 'external'];
const TASK_STATUSES: readonly TaskStatus[] = ['pending', 'in_progress', 'completed'];
const KINDS: readonly ActivityKind[] = [
  'prompt', 'think', 'respond', 'read', 'search', 'edit', 'write', 'run', 'test', 'git', 'web', 'browser', 'plan', 'delegate',
  'communicate', 'ask', 'mcp', 'skill', 'wait', 'error', 'compact', 'done', 'other',
];
// Caracteres de controle e marcas de direção do texto: fora de qualquer texto que vem de outro computador.
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f‎‏‪-‮⁦-⁩]/g;

function rec(v: unknown, what: string): Rec {
  if (!v || typeof v !== 'object' || Array.isArray(v)) throw new RelayPacketError(tr('{0}: esperado um objeto', [what]));
  return v as Rec;
}

function str(r: Rec, key: string, max: number, what: string): string {
  const v = r[key];
  if (typeof v !== 'string') throw new RelayPacketError(tr('{0}: esperado texto', [`${what}.${key}`]));
  const s = v.replace(CONTROL, '').trim();
  if (!s) throw new RelayPacketError(tr('{0}: vazio', [`${what}.${key}`]));
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

function optStr(r: Rec, key: string, max: number, what: string): string | undefined {
  if (r[key] === undefined || r[key] === null) return undefined;
  const v = r[key];
  if (typeof v !== 'string') throw new RelayPacketError(tr('{0}: esperado texto', [`${what}.${key}`]));
  const s = v.replace(CONTROL, '').trim();
  if (!s) return undefined;
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

function num(r: Rec, key: string, what: string, opt = false): number | undefined {
  const v = r[key];
  if (v === undefined && opt) return undefined;
  if (typeof v !== 'number' || !Number.isFinite(v) || v < 0) throw new RelayPacketError(tr('{0}: esperado um número não negativo', [`${what}.${key}`]));
  return v;
}

function oneOf<T extends string>(r: Rec, key: string, list: readonly T[], what: string): T {
  const v = r[key];
  if (typeof v !== 'string' || !(list as readonly string[]).includes(v)) throw new RelayPacketError(tr('{0}: valor desconhecido', [`${what}.${key}`]));
  return v as T;
}

function arr(r: Rec, key: string, max: number, what: string): unknown[] {
  const v = r[key];
  if (v === undefined) return [];
  if (!Array.isArray(v)) throw new RelayPacketError(tr('{0}: esperada uma lista', [`${what}.${key}`]));
  if (v.length > max) throw new RelayPacketError(tr('{0}: mais de {1} itens', [`${what}.${key}`, max]));
  return v;
}

function parseActivity(raw: unknown, what: string): Activity {
  const r = rec(raw, what);
  const a: Activity = {
    id: str(r, 'id', 300, what),
    kind: oneOf(r, 'kind', KINDS, what),
    icon: str(r, 'icon', 16, what),
    text: str(r, 'text', 120, what),
    at: num(r, 'at', what)!,
  };
  const detail = optStr(r, 'detail', 600, what);
  if (detail) a.detail = detail;
  const tool = optStr(r, 'tool', 100, what);
  if (tool) a.tool = tool;
  const d = num(r, 'durationMs', what, true);
  if (d !== undefined) a.durationMs = d;
  if (r.error === true) a.error = true;
  return a;
}

function parseStats(raw: unknown, what: string): AgentStats {
  const r = rec(raw, what);
  const s: AgentStats = {
    toolCalls: num(r, 'toolCalls', what)!,
    tokensIn: num(r, 'tokensIn', what)!,
    tokensOut: num(r, 'tokensOut', what)!,
    subagents: num(r, 'subagents', what)!,
  };
  for (const k of ['costUSD', 'linesAdded', 'linesRemoved', 'compactions'] as const) {
    const v = num(r, k, what, true);
    if (v !== undefined) s[k] = v;
  }
  return s;
}

function parseAgent(raw: unknown, i: number): RelayAgent {
  const what = `agents[${i}]`;
  const r = rec(raw, what);
  const kind = oneOf(r, 'kind', ['main', 'sub'] as const, what);
  const look = oneOf(r, 'look', ['f', 'm'] as const, what);
  const seed = parseSeed(r.seed);
  if (seed === null) throw new RelayPacketError(tr('{0}: inválido', [`${what}.seed`]));
  const a: RelayAgent = {
    id: str(r, 'id', 300, what),
    kind,
    room: str(r, 'room', 80, what),
    name: str(r, 'name', 40, what),
    look,
    seed,
    role: str(r, 'role', 80, what),
    sessionId: str(r, 'sessionId', 200, what),
    status: oneOf(r, 'status', STATUSES, what),
    recent: arr(r, 'recent', RELAY_MAX_RECENT, what).map((x, j) => parseActivity(x, `${what}.recent[${j}]`)),
    tasks: arr(r, 'tasks', RELAY_MAX_TASKS, what).map((x, j) => {
      const w = `${what}.tasks[${j}]`;
      const t = rec(x, w);
      const task: TaskItem = { id: str(t, 'id', 100, w), title: str(t, 'title', 300, w), status: oneOf(t, 'status', TASK_STATUSES, w) };
      const af = optStr(t, 'activeForm', 300, w);
      if (af) task.activeForm = af;
      return task;
    }),
    startedAt: num(r, 'startedAt', what)!,
    lastEventAt: num(r, 'lastEventAt', what)!,
    stats: parseStats(r.stats, `${what}.stats`),
  };
  if (kind === 'sub') a.parentId = str(r, 'parentId', 300, what);
  if (r.provider !== undefined) a.provider = oneOf(r, 'provider', PROVIDERS, what);
  if (r.parts !== undefined) {
    const parts = parseAppearanceParts(r.parts);
    if (parts) a.parts = parts;
  }
  const title = optStr(r, 'title', 200, what);
  if (title) a.title = title;
  const waitingFor = optStr(r, 'waitingFor', 120, what);
  if (waitingFor) a.waitingFor = waitingFor;
  if (r.activity !== undefined) a.activity = parseActivity(r.activity, `${what}.activity`);
  const shells = arr(r, 'shells', RELAY_MAX_SHELLS, what).map((x, j): ShellJob => {
    const w = `${what}.shells[${j}]`;
    const s = rec(x, w);
    const job: ShellJob = {
      id: str(s, 'id', 200, w),
      label: str(s, 'label', 120, w),
      startedAt: num(s, 'startedAt', w)!,
      background: s.background === true,
      kind: oneOf(s, 'kind', ['shell', 'monitor'] as const, w),
    };
    const command = optStr(s, 'command', 400, w);
    if (command) job.command = command;
    return job;
  });
  if (shells.length) a.shells = shells;
  const model = optStr(r, 'model', 100, what);
  if (model) a.model = model;
  const branch = optStr(r, 'gitBranch', 200, what);
  if (branch) a.gitBranch = branch;
  if (r.background === true) a.background = true;
  return a;
}

/** Valida um pacote recebido; lança RelayPacketError com o motivo. */
export function parseRelayPacket(raw: unknown): RelayPacket {
  const r = rec(raw, tr('pacote'));
  if (r.v !== RELAY_VERSION) throw new RelayPacketError(tr('versão do pacote não suportada: {0} (esperada {1})', [String(r.v), RELAY_VERSION]));
  const agents = arr(r, 'agents', RELAY_MAX_AGENTS, 'pacote').map(parseAgent);
  const ids = new Set<string>();
  for (const a of agents) {
    if (ids.has(a.id)) throw new RelayPacketError(tr('agente repetido: {0}', [a.id]));
    ids.add(a.id);
  }
  const packet: RelayPacket = { v: RELAY_VERSION, agents };
  const version = optStr(r, 'version', 40, 'pacote');
  if (version) packet.version = version;
  return packet;
}
