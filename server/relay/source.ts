// Fonte do escritório compartilhado (relay), no Habblaud central: recebe o pacote de cada membro (POST
// /api/relay/push, server/relay/http.ts) e reconcilia com o Office. Cada membro vira uma conta (o nome dele) e cada
// agente dele, um personagem numa sala própria do membro (ou, com HABBLAUD_RELAY_ROOMS=project, numa sala por nome de
// projeto, dividida com quem trabalha num projeto de mesmo nome).
//
// O pacote é o estado completo (shared/relay.ts): agente novo entra, agente que sumiu sai, atividade de id ainda não
// visto vira atividade aqui. O "Concluiu", o "Precisa de você" e os balões de espera são sintetizados pelo próprio
// Office do central a partir do status (os do computador de origem ficam de fora para não aparecerem dobrados). O
// primeiro pacote de um membro (ao conectar ou reconectar) entra como boot: sem avisos nem feed do que já existia.
// Sem pacote por HABBLAUD_RELAY_TTL segundos (padrão 60), os agentes do membro saem: o computador desligou.
import type { Activity, AgentStatus, SourceInfo } from '../../shared/types';
import type { RelayAgent, RelayPacket } from '../../shared/relay';
import { tr } from '../../shared/i18n';
import type { AccountsService } from '../accounts/service';
import type { NameStore } from '../model/names';
import type { Office } from '../model/office';
import type { AgentSource } from '../sources/source';
import type { RelayMember } from './members';

export type RelayRoomMode = 'member' | 'project';

/** Raiz das salas do relay: nunca uma pasta de verdade deste computador. */
export const RELAY_ROOT = '/~relay';
export const DEFAULT_RELAY_TTL_S = 60;
const SWEEP_MS = 10_000;
/** Ids de atividade já vistos guardados por agente (a janela do pacote é bem menor). */
const SEEN_LIMIT = 400;
/** Atividades que o Office de origem sintetiza pelo status: o central sintetiza as dele. */
const SYNTH_RE = /#(?:wait|done|busy|shell-wait):\d+$/;
/** Cores dos membros, na ordem em que conectam. */
const MEMBER_COLORS = ['#f08a3c', '#4aa8e8', '#5cc97b', '#a77bf3', '#f06fa0', '#e8c547', '#38c6c6', '#ff8c69'] as const;

interface TrackedAgent {
  hubId: string;
  kind: 'main' | 'sub';
  roomPath: string;
  sessionId: string;
  seen: Set<string>;
}

interface MemberState {
  member: RelayMember;
  account: string;
  lastAt: number;
  connected: boolean;
  version?: string;
  agents: Map<string, TrackedAgent>;
}

export interface RelaySourceOptions {
  accounts: AccountsService;
  office: Office;
  names: NameStore;
  rooms?: RelayRoomMode;
  ttlS?: number;
  now?: () => number;
  /** Varredura dos membros calados (desligada nos testes, que chamam sweep()). */
  sweep?: boolean;
}

/** Trecho de caminho seguro a partir de um nome de sala ("api / web" -> "api - web"). */
function segment(name: string): string {
  const s = name.replace(/[\\/]+/g, '-').replace(/\s+/g, ' ').trim();
  return s && s !== '.' && s !== '..' ? s : '_';
}

export class RelaySource implements AgentSource {
  readonly provider = 'claude' as const;
  private readonly members = new Map<string, MemberState>();
  /** Nome exibido de cada sala do relay, pelo caminho (vai para o roomAlias do Office). */
  private readonly roomTitles = new Map<string, string>();
  private readonly now: () => number;
  private readonly ttlMs: number;
  private readonly mode: RelayRoomMode;
  private timer: ReturnType<typeof setInterval> | null = null;

  constructor(private readonly opts: RelaySourceOptions) {
    this.now = opts.now ?? Date.now;
    this.ttlMs = Math.max(10, opts.ttlS ?? DEFAULT_RELAY_TTL_S) * 1000;
    this.mode = opts.rooms ?? 'member';
  }

  start(): void {
    if (this.opts.sweep === false || this.timer) return;
    this.timer = setInterval(() => this.sweep(), SWEEP_MS);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  sources(): SourceInfo[] {
    return [...this.members.values()].map((m) => ({
      label: m.account,
      provider: 'claude' as const,
      path: `relay:${m.member.id}`,
      sessions: [...m.agents.values()].filter((a) => a.kind === 'main').length,
      ok: m.connected,
      ...(m.connected ? {} : { error: tr('sem notícias de {0}', [m.member.name]) }),
    }));
  }

  /** Não há arquivo de conversa aqui: o terminal e o histórico não mostram agentes de outros computadores. */
  transcriptPathOf(): string | undefined {
    return undefined;
  }

  /** O agente veio de outro computador (o central não age sobre ele). */
  owns(agentId: string): boolean {
    return agentId.startsWith('relay:');
  }

  /** Nome da sala de um caminho do relay (ou undefined, se não é uma sala do relay). */
  roomTitle(path: string): string | undefined {
    return this.roomTitles.get(path);
  }

  /** Membros conectados agora (para o log e o /api/health). */
  connected(): Array<{ id: string; name: string; agents: number; version?: string }> {
    return [...this.members.values()]
      .filter((m) => m.connected)
      .map((m) => ({ id: m.member.id, name: m.member.name, agents: m.agents.size, ...(m.version ? { version: m.version } : {}) }));
  }

  /** Tira os agentes dos membros sem pacote há mais de HABBLAUD_RELAY_TTL segundos. */
  sweep(): void {
    const limit = this.now() - this.ttlMs;
    for (const m of this.members.values()) if (m.connected && m.lastAt < limit) this.disconnect(m);
  }

  /** O membro saiu da lista (ou foi desligado): os agentes dele saem já. */
  disconnectMember(id: string): void {
    const m = this.members.get(id);
    if (m?.connected) this.disconnect(m);
  }

  applyPacket(member: RelayMember, packet: RelayPacket): void {
    const m = this.memberState(member);
    const office = this.opts.office;
    const first = !m.connected;
    m.lastAt = this.now();
    m.connected = true;
    if (packet.version) m.version = packet.version;
    if (first) office.beginBoot();
    try {
      const present = new Set<string>();
      const ordered = [...packet.agents].sort((a, b) => (a.kind === b.kind ? 0 : a.kind === 'main' ? -1 : 1));
      for (const a of ordered) {
        if (this.applyAgent(m, a, first)) present.add(a.id);
      }
      // Quem não veio no pacote saiu do escritório de origem.
      for (const [localId, t] of [...m.agents]) {
        if (present.has(localId)) continue;
        this.leave(t);
        m.agents.delete(localId);
      }
    } finally {
      if (first) office.endBoot();
    }
  }

  // ---------------------------------------------------------------- por dentro

  private memberState(member: RelayMember): MemberState {
    let m = this.members.get(member.id);
    if (!m) {
      m = { member, account: member.id, lastAt: 0, connected: false, agents: new Map() };
      this.members.set(member.id, m);
      this.register();
    } else if (m.member.name !== member.name) {
      m.member = member;
      this.register();
      // O nome do membro está no nome das salas dele.
      for (const t of m.agents.values()) {
        const title = this.roomTitles.get(t.roomPath);
        if (title !== undefined) this.roomTitles.set(t.roomPath, this.titleFor(member, this.roomFromPath(t.roomPath)));
      }
      this.opts.office.refreshRoomNames();
    }
    return m;
  }

  /** Registra (de novo) as contas dos membros, sempre na mesma ordem: os ids não mudam. */
  private register(): void {
    const list = [...this.members.values()];
    const entries = this.opts.accounts.setGroupAccounts(
      'relay',
      'claude',
      list.map((m, i) => ({
        dir: `relay:${m.member.id}`,
        detected: {
          id: m.member.id,
          configDir: `relay:${m.member.id}`,
          short: m.member.name.charAt(0).toUpperCase() || '?',
          name: m.member.name,
          color: MEMBER_COLORS[i % MEMBER_COLORS.length],
        },
      })),
    );
    entries.forEach((e, i) => {
      list[i].account = e.id;
    });
  }

  private roomPathOf(m: MemberState, room: string): string {
    const path = this.mode === 'project' ? `${RELAY_ROOT}/${segment(room)}` : `${RELAY_ROOT}/${m.member.id}/${segment(room)}`;
    this.roomTitles.set(path, this.titleFor(m.member, room));
    return path;
  }

  private titleFor(member: RelayMember, room: string): string {
    return this.mode === 'project' ? room : `${room} · ${member.name}`;
  }

  private roomFromPath(path: string): string {
    return path.slice(path.lastIndexOf('/') + 1);
  }

  /** Aplica um agente do pacote; false = não entrou (subagente sem o pai, ou já encerrado). */
  private applyAgent(m: MemberState, a: RelayAgent, first: boolean): boolean {
    const office = this.opts.office;
    const hubId = `relay:${m.member.id}:${a.id}`;
    let t = m.agents.get(a.id);
    if (a.status === 'offline') {
      if (t) this.leave(t);
      m.agents.delete(a.id);
      return false;
    }
    const known = t && office.has(hubId) && office.get(hubId)!.status !== 'offline';
    if (!t || !known) {
      const created = this.enter(m, a, hubId);
      if (!created) return false;
      t = created;
      m.agents.set(a.id, t);
    } else if (a.kind === 'main') {
      const path = this.roomPathOf(m, a.room);
      if (path !== t.roomPath) {
        office.moveMain(hubId, path);
        t.roomPath = path;
      }
      if (a.sessionId !== t.sessionId) {
        office.switchSession(hubId, a.sessionId);
        t.sessionId = a.sessionId;
      }
    }

    // Atividades antes do status: o "Concluiu" sintetizado pela mudança de status fica por último.
    for (const act of a.recent) this.activity(t, act, act.id === a.activity?.id, first);
    if (a.activity && !a.recent.some((x) => x.id === a.activity!.id)) this.activity(t, a.activity, true, first);

    office.applyTranscript(hubId, {
      title: a.title,
      tasks: a.tasks,
      stats: a.stats,
      model: a.model,
      gitBranch: a.gitBranch,
      firstAt: a.kind === 'sub' ? a.startedAt : undefined,
      lastAt: a.lastEventAt,
    });
    office.setShells(hubId, a.shells ?? []);
    this.status(hubId, a);
    return true;
  }

  private enter(m: MemberState, a: RelayAgent, hubId: string): TrackedAgent | undefined {
    const office = this.opts.office;
    const names = this.opts.names;
    if (a.kind === 'main') {
      const roomPath = this.roomPathOf(m, a.room);
      // O personagem vem com o nome e a aparência do escritório de origem (se o nome estiver livre aqui).
      if (!names.get(a.sessionId)) names.remember(a.sessionId, { name: a.name, look: a.look }, { seed: a.seed, parts: a.parts });
      office.addMain({
        id: hubId,
        provider: a.provider,
        account: m.account,
        sessionId: a.sessionId,
        cwd: roomPath,
        role: a.role,
        startedAt: a.startedAt,
        status: mainStatus(a.status),
        waitingFor: a.waitingFor,
      });
      return { hubId, kind: 'main', roomPath, sessionId: a.sessionId, seen: new Set() };
    }
    if (a.status === 'done') return undefined;
    const parent = a.parentId ? m.agents.get(a.parentId) : undefined;
    if (!parent) return undefined;
    if (!names.get(hubId)) names.remember(hubId, { name: a.name, look: a.look });
    const ok = office.addSub({
      id: hubId,
      parentId: parent.hubId,
      sessionId: a.sessionId,
      role: a.role,
      title: a.title,
      background: !!a.background,
      startedAt: a.startedAt,
      idle: a.status === 'idle',
      provider: a.provider,
    });
    return ok ? { hubId, kind: 'sub', roomPath: parent.roomPath, sessionId: a.sessionId, seen: new Set() } : undefined;
  }

  private activity(t: TrackedAgent, act: Activity, current: boolean, first: boolean): void {
    if (t.seen.has(act.id)) return;
    t.seen.add(act.id);
    if (t.seen.size > SEEN_LIMIT) {
      const keep = [...t.seen].slice(-SEEN_LIMIT / 2);
      t.seen = new Set(keep);
    }
    if (SYNTH_RE.test(act.id)) return;
    this.opts.office.addActivity(t.hubId, { ...act, id: `${t.hubId}|${act.id}` }, current, { feed: !first });
  }

  private status(hubId: string, a: RelayAgent): void {
    const office = this.opts.office;
    if (a.kind === 'sub') {
      if (a.status === 'done') {
        office.completeSub(hubId);
        return;
      }
      if (office.isSubDone(hubId)) office.reactivateSub(hubId);
    }
    office.setStatus(hubId, mainStatus(a.status), a.waitingFor);
    if (a.status === 'shell') office.fillShellActivity(hubId);
    else if (a.status === 'working') office.fillWorkingActivity(hubId);
  }

  private leave(t: TrackedAgent): void {
    const office = this.opts.office;
    if (!office.has(t.hubId)) return;
    if (t.kind === 'main') office.closeMain(t.hubId);
    else office.completeSub(t.hubId, { notify: false });
  }

  private disconnect(m: MemberState): void {
    m.connected = false;
    // Subagentes saem com o principal (closeMain); os soltos, um a um.
    for (const t of m.agents.values()) if (t.kind === 'main') this.leave(t);
    for (const t of m.agents.values()) if (t.kind === 'sub') this.leave(t);
    m.agents.clear();
    this.opts.office.markDirty();
  }
}

/** 'done' e 'offline' não são status de quem está no escritório: viram ocioso. */
function mainStatus(s: AgentStatus): AgentStatus {
  return s === 'done' || s === 'offline' ? 'idle' : s;
}
