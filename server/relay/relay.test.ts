// Escritório compartilhado: pacote (montar/validar), fonte do central, membros, configuração e o caminho inteiro
// uplink -> POST /api/relay/push -> central.
import http from 'node:http';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { buildRelayPacket, parseRelayPacket, RelayPacketError, type RelayAgent, type RelayPacket } from '../../shared/relay';
import type { Activity, AgentInfo } from '../../shared/types';
import { AccountsService } from '../accounts/service';
import { setQuiet } from '../log';
import { NameStore } from '../model/names';
import { Office } from '../model/office';
import { parseRelayConfig } from './config';
import { createRelayRoute } from './http';
import { hashRelayToken, newRelayToken, RelayMembers, serializeMembers, type RelayMember } from './members';
import { RelaySource } from './source';
import { RelayUplink } from './uplink';
import { passwordHash, run as memberCli } from '../../scripts/relay-member';
import { parsePasswordHash, verifyPassword } from '../remote/password';

setQuiet(true);

const ANA: RelayMember = { id: 'ana', name: 'Ana', tokenSha256: hashRelayToken('tok-ana') };
const T0 = 1_800_000_000_000;

let cleanups: Array<() => void> = [];
afterEach(() => {
  for (const c of cleanups.splice(0)) c();
});

function act(id: string, at: number, extra: Partial<Activity> = {}): Activity {
  return { id, at, kind: 'edit', icon: '✏️', text: `Editando ${id}`, detail: `/home/ana/proj/${id}.ts`, ...extra };
}

function agent(p: Partial<RelayAgent> = {}): RelayAgent {
  return {
    id: 'ana-pc:1',
    kind: 'main',
    room: 'loja',
    name: 'Marina',
    look: 'f',
    seed: 1234,
    role: 'Agente principal',
    sessionId: 'sess-1',
    status: 'working',
    recent: [act('a1', T0 - 1000)],
    activity: act('a1', T0 - 1000),
    tasks: [],
    startedAt: T0 - 60_000,
    lastEventAt: T0 - 1000,
    stats: { toolCalls: 3, tokensIn: 100, tokensOut: 50, subagents: 0 },
    ...p,
  };
}

function hub(opts: { rooms?: 'member' | 'project' } = {}) {
  let clock = T0;
  const now = () => clock;
  const late: { office?: Office; relay?: RelaySource } = {};
  const accounts = new AccountsService({ dirs: [], home: '/home/x', env: {}, now, onChange: () => late.office?.markDirty() });
  const names = new NameStore(null);
  const office = new Office({
    names,
    roomAlias: (path) => late.relay?.roomTitle(path),
    version: 'teste',
    startedAt: clock,
    accounts: (s) => accounts.list(s),
    sources: () => [],
    accountName: (id) => accounts.find(id)?.detected.name,
    now,
  });
  late.office = office;
  const relay = new RelaySource({ accounts, office, names, now, sweep: false, rooms: opts.rooms });
  late.relay = relay;
  const push = (agents: RelayAgent[], member = ANA) => relay.applyPacket(member, { v: 1, agents });
  return {
    accounts,
    office,
    relay,
    push,
    advance(ms: number) {
      clock += ms;
      office.tick();
    },
    get: (id = 'ana-pc:1', member = 'ana') => office.get(`relay:${member}:${id}`),
  };
}

describe('pacote do relay', () => {
  const info = (p: Partial<AgentInfo>): AgentInfo => ({
    id: 'c:1',
    kind: 'main',
    roomId: '/home/ana/proj/loja',
    name: 'Marina',
    look: 'f',
    role: 'Agente principal',
    sessionId: 's1',
    account: '.claude',
    status: 'working',
    recent: [act('a1', T0)],
    activity: act('a1', T0),
    tasks: [{ id: '1', title: 'Testes', status: 'in_progress' }],
    startedAt: T0,
    lastEventAt: T0,
    statusSince: T0,
    stats: { toolCalls: 1, tokensIn: 1, tokensOut: 1, subagents: 0 },
    seed: 7,
    ...p,
  });

  it('leva o nome da sala (nunca o caminho), tira os detalhes quando pedido e pula o demo e o subagente sem pai', () => {
    const agents = [
      info({}),
      info({ id: 'demo:x', name: 'Demo' }),
      info({ id: 'c:1:sub', kind: 'sub', parentId: 'c:1', name: 'Explorer' }),
      info({ id: 'orfao', kind: 'sub', parentId: 'sumiu' }),
      info({ id: 'c:2', permission: { id: 'p' } as AgentInfo['permission'], reply: { id: 'r', ask: '?', options: [], at: T0 } }),
    ];
    const p = buildRelayPacket(agents, { roomName: () => 'loja', details: false, skip: (a) => a.id.startsWith('demo:') }, '1.0.5');
    expect(p.agents.map((a) => a.id)).toEqual(['c:1', 'c:2', 'c:1:sub']);
    expect(JSON.stringify(p)).not.toContain('/home/ana');
    expect(p.agents[0].activity?.detail).toBeUndefined();
    expect(p.agents[1]).not.toHaveProperty('permission');
    expect(p.agents[1]).not.toHaveProperty('reply');
    const withDetails = buildRelayPacket(agents.slice(0, 1), { roomName: () => 'loja', details: true });
    expect(withDetails.agents[0].activity?.detail).toBe('/home/ana/proj/a1.ts');
    // O que sai passa na validação do central.
    expect(parseRelayPacket(JSON.parse(JSON.stringify(p)))).toEqual(p);
  });

  it('recusa versão errada, campos fora do formato, listas grandes e ids repetidos', () => {
    expect(() => parseRelayPacket({ v: 2, agents: [] })).toThrow(RelayPacketError);
    expect(() => parseRelayPacket({ v: 1, agents: [{ ...agent(), status: 'dançando' }] })).toThrow(/status/);
    expect(() => parseRelayPacket({ v: 1, agents: [{ ...agent(), seed: -1 }] })).toThrow(/seed/);
    expect(() => parseRelayPacket({ v: 1, agents: [{ ...agent(), kind: 'sub' }] })).toThrow(/parentId/);
    expect(() => parseRelayPacket({ v: 1, agents: Array.from({ length: 201 }, (_, i) => agent({ id: `x${i}` })) })).toThrow(/200/);
    expect(() => parseRelayPacket({ v: 1, agents: [agent(), agent()] })).toThrow(/repetido/);
    // Texto longo é cortado e caracteres de controle somem.
    const p = parseRelayPacket({ v: 1, agents: [agent({ title: `a‮b${'x'.repeat(500)}` })] });
    expect(p.agents[0].title).toMatch(/^abx+…$/);
    expect(p.agents[0].title!.length).toBe(200);
  });
});

describe('RelaySource (central)', () => {
  it('o primeiro pacote registra o membro como conta e põe o agente na sala dele, com o nome de origem', () => {
    const h = hub();
    h.push([agent()]);
    const a = h.get();
    expect(a).toMatchObject({ kind: 'main', account: 'ana', name: 'Marina', look: 'f', status: 'working', sessionId: 'sess-1' });
    expect(a!.seed).toBe(1234);
    expect(h.office.roomPath(a!.roomId)).toBe('/~relay/ana/loja');
    expect(h.office.roomName(a!.roomId)).toBe('loja · Ana');
    expect(h.accounts.find('ana')?.detected.name).toBe('Ana');
    expect(h.relay.sources()).toEqual([{ label: 'ana', provider: 'claude', path: 'relay:ana', sessions: 1, ok: true }]);
    expect(h.relay.transcriptPathOf()).toBeUndefined();
    // Boot: as atividades que já existiam não viram aviso nem novidade.
    const c = h.office.commit();
    expect(c.notices).toEqual([]);
  });

  it('atividades novas entram uma vez; as sintetizadas na origem ficam de fora; o fim do turno é sintetizado aqui', () => {
    const h = hub();
    h.push([agent({ recent: [act('a1', T0 - 1000), act('a2', T0)], activity: act('a2', T0) })]);
    h.push([agent({ recent: [act('a1', T0 - 1000), act('a2', T0)], activity: act('a2', T0) })]);
    const recent = h.get()!.recent.map((x) => x.id);
    expect(recent).toEqual(['relay:ana:ana-pc:1|a1', 'relay:ana:ana-pc:1|a2']);
    h.office.commit();
    h.advance(5_000);
    const done: Activity = { id: 'ana-pc:1#done:3', at: T0 + 5_000, kind: 'done', icon: '✅', text: 'Concluiu' };
    h.push([agent({ status: 'idle', recent: [act('a1', T0 - 1000), act('a2', T0), done], activity: done })]);
    const a = h.get()!;
    expect(a.status).toBe('idle');
    expect(a.recent.filter((x) => x.kind === 'done')).toHaveLength(1);
    expect(a.activity?.id).toMatch(/^relay:ana:ana-pc:1#done:/);
    const c = h.office.commit();
    expect(c.notices.map((n) => n.text)).toEqual([expect.stringContaining('Marina concluiu em loja · Ana')]);
  });

  it('esperando você vira aviso; sair do pacote encerra a sessão', () => {
    const h = hub();
    h.push([agent()]);
    h.office.commit();
    h.push([agent({ status: 'waiting', waitingFor: 'aprovar uma permissão' })]);
    expect(h.get()).toMatchObject({ status: 'waiting', waitingFor: 'aprovar uma permissão' });
    expect(h.office.commit().notices.some((n) => n.level === 'alert')).toBe(true);
    h.push([]);
    expect(h.get()?.status).toBe('offline');
  });

  it('subagente entra na sala do pai e é entregue quando chega como done', () => {
    const h = hub();
    const sub = agent({ id: 'ana-pc:1:s', kind: 'sub', parentId: 'ana-pc:1', name: 'Explorer', role: 'Explore', title: 'Achar o bug', recent: [], activity: undefined });
    h.push([sub, agent()]);
    const s = h.get('ana-pc:1:s')!;
    expect(s).toMatchObject({ kind: 'sub', parentId: 'relay:ana:ana-pc:1', name: 'Explorer', status: 'working', title: 'Achar o bug' });
    expect(s.roomId).toBe(h.get()!.roomId);
    h.push([agent(), { ...sub, status: 'done' }]);
    expect(h.get('ana-pc:1:s')?.status).toBe('done');
  });

  it('membro calado além do prazo sai do escritório; ao voltar, entra de novo', () => {
    const h = hub();
    h.push([agent()]);
    h.advance(61_000);
    h.relay.sweep();
    expect(h.get()?.status).toBe('offline');
    expect(h.relay.sources()[0].ok).toBe(false);
    h.advance(30_000);
    h.push([agent()]);
    expect(h.get()?.status).toBe('working');
  });

  it('dois membros com projeto de mesmo nome: salas separadas por padrão, a mesma com rooms=project', () => {
    const bruno: RelayMember = { id: 'bruno', name: 'Bruno', tokenSha256: hashRelayToken('b') };
    const sep = hub();
    sep.push([agent()]);
    sep.push([agent({ id: 'b:1', sessionId: 'sess-b', name: 'Otto', look: 'm' })], bruno);
    expect(sep.get()!.roomId).not.toBe(sep.get('b:1', 'bruno')!.roomId);
    const shared = hub({ rooms: 'project' });
    shared.push([agent()]);
    shared.push([agent({ id: 'b:1', sessionId: 'sess-b', name: 'Otto', look: 'm' })], bruno);
    expect(shared.get()!.roomId).toBe(shared.get('b:1', 'bruno')!.roomId);
    expect(shared.office.roomName(shared.get()!.roomId)).toBe('loja');
    expect(shared.accounts.find('bruno')?.detected.name).toBe('Bruno');
  });

  it('nome de sala com barras não escapa da raiz do relay', () => {
    const h = hub();
    h.push([agent({ room: '../../etc' })]);
    expect(h.office.roomPath(h.get()!.roomId)).toBe('/~relay/ana/..-..-etc');
  });
});

describe('membros', () => {
  it('autentica pelo token e relê o arquivo quando ele muda', () => {
    const dir = mkdtempSync(join(tmpdir(), 'hb-relay-'));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const file = join(dir, 'relay-members.json');
    let clock = T0;
    const members = new RelayMembers(file, () => clock);
    expect(members.authenticate('tok-ana')).toBeUndefined();
    writeFileSync(file, serializeMembers([ANA, { id: 'Mal', name: 'x', tokenSha256: 'zz' } as RelayMember]));
    clock += 10_000;
    expect(members.authenticate('tok-ana')?.id).toBe('ana');
    expect(members.authenticate('outro')).toBeUndefined();
    expect(members.authenticate(undefined)).toBeUndefined();
    expect(members.all().map((m) => m.id)).toEqual(['ana']);
  });

  it('o script cria, troca o token e remove membros, guardando só o hash', () => {
    const dir = mkdtempSync(join(tmpdir(), 'hb-relay-cli-'));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const env = { HABBLAUD_DATA_DIR: dir };
    const out: string[] = [];
    expect(memberCli(['add', 'ana', 'Ana', 'Souza'], env, (s) => out.push(s))).toBe(0);
    const token = out.join('\n').match(/HABBLAUD_RELAY_TOKEN=(\S+)/)![1];
    const members = new RelayMembers(join(dir, 'relay-members.json'));
    expect(members.authenticate(token)).toMatchObject({ id: 'ana', name: 'Ana Souza' });
    expect(memberCli(['add', 'ana'], env, () => {})).toBe(1);
    expect(memberCli(['add', 'Ana!'], env, () => {})).toBe(1);
    out.length = 0;
    expect(memberCli(['rotate', 'ana'], env, (s) => out.push(s))).toBe(0);
    const token2 = out.join('\n').match(/HABBLAUD_RELAY_TOKEN=(\S+)/)![1];
    const again = new RelayMembers(join(dir, 'relay-members.json'));
    expect(again.authenticate(token)).toBeUndefined();
    expect(again.authenticate(token2)?.id).toBe('ana');
    expect(memberCli(['remove', 'ana'], env, () => {})).toBe(0);
    expect(new RelayMembers(join(dir, 'relay-members.json')).all()).toEqual([]);
    expect(newRelayToken()).toMatch(/^hbr_[A-Za-z0-9_-]{43}$/);
  });

  it('password: o hash serve para o login da porta remota', async () => {
    const hash = await passwordHash('uma senha boa\n');
    const parsed = parsePasswordHash(hash);
    expect(parsed).toBeDefined();
    expect(await verifyPassword('uma senha boa', parsed!)).toBe(true);
    expect(await passwordHash('\n')).toBeUndefined();
  });
});

describe('configuração', () => {
  it('central e uplink', () => {
    expect(parseRelayConfig({}, '/d')).toEqual({ warnings: [] });
    expect(parseRelayConfig({ HABBLAUD_RELAY_HUB: '1' }, '/d').hub).toEqual({ membersFile: join('/d', 'relay-members.json'), rooms: 'member', ttlS: 60 });
    expect(parseRelayConfig({ HABBLAUD_RELAY_HUB: '1', HABBLAUD_RELAY_ROOMS: 'project', HABBLAUD_RELAY_TTL: '120' }, '/d').hub).toMatchObject({ rooms: 'project', ttlS: 120 });
    expect(parseRelayConfig({ HABBLAUD_RELAY_URL: 'https://vps.exemplo.com/', HABBLAUD_RELAY_TOKEN: 't' }, '/d').uplink).toEqual({ url: 'https://vps.exemplo.com', token: 't', details: true });
    expect(parseRelayConfig({ HABBLAUD_RELAY_URL: 'https://vps.exemplo.com', HABBLAUD_RELAY_TOKEN: 't', HABBLAUD_RELAY_DETAILS: '0' }, '/d').uplink?.details).toBe(false);
    // http:// só no loopback ou com HABBLAUD_RELAY_INSECURE.
    const http1 = parseRelayConfig({ HABBLAUD_RELAY_URL: 'http://vps.exemplo.com', HABBLAUD_RELAY_TOKEN: 't' }, '/d');
    expect(http1.uplink).toBeUndefined();
    expect(http1.warnings[0]).toMatch(/https/);
    expect(parseRelayConfig({ HABBLAUD_RELAY_URL: 'http://100.64.0.1:4747', HABBLAUD_RELAY_TOKEN: 't', HABBLAUD_RELAY_INSECURE: '1' }, '/d').uplink?.url).toBe('http://100.64.0.1:4747');
    expect(parseRelayConfig({ HABBLAUD_RELAY_URL: 'http://127.0.0.1:4747', HABBLAUD_RELAY_TOKEN: 't' }, '/d').uplink).toBeDefined();
    expect(parseRelayConfig({ HABBLAUD_RELAY_URL: 'https://vps.exemplo.com/x', HABBLAUD_RELAY_TOKEN: 't' }, '/d').uplink).toBeUndefined();
    expect(parseRelayConfig({ HABBLAUD_RELAY_URL: 'https://vps.exemplo.com' }, '/d').warnings[0]).toMatch(/HABBLAUD_RELAY_TOKEN/);
    const fromFile = parseRelayConfig({ HABBLAUD_RELAY_URL: 'https://v.com', HABBLAUD_RELAY_TOKEN_FILE: '/tok', HABBLAUD_RELAY_CA: '/ca' }, '/d', (p) => Buffer.from(p === '/tok' || p.endsWith('tok') ? 'segredo\n' : 'PEM'));
    expect(fromFile.uplink).toMatchObject({ token: 'segredo', ca: Buffer.from('PEM') });
  });
});

describe('uplink -> central (HTTP)', () => {
  it('manda o escritório com o token, o central aplica; token errado dá 401', async () => {
    const h = hub();
    const dir = mkdtempSync(join(tmpdir(), 'hb-relay-http-'));
    const file = join(dir, 'relay-members.json');
    writeFileSync(file, serializeMembers([ANA]));
    const route = createRelayRoute({ members: new RelayMembers(file), source: h.relay });
    const server = http.createServer((req, res) => {
      if (!route(req, res, new URL(req.url ?? '/', 'http://x').pathname)) {
        res.writeHead(404);
        res.end();
      }
    });
    await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok));
    cleanups.push(() => {
      server.close();
      rmSync(dir, { recursive: true, force: true });
    });
    const port = (server.address() as { port: number }).port;
    const local: AgentInfo = {
      id: 'c:9',
      kind: 'main',
      roomId: '/home/ana/loja',
      name: 'Marina',
      look: 'f',
      role: 'Agente principal',
      sessionId: 's9',
      account: '.claude',
      status: 'working',
      recent: [act('a1', T0)],
      activity: act('a1', T0),
      tasks: [],
      startedAt: T0,
      lastEventAt: T0,
      statusSince: T0,
      stats: { toolCalls: 0, tokensIn: 0, tokensOut: 0, subagents: 0 },
      seed: 1,
    };
    const mk = (token: string) =>
      new RelayUplink({
        config: { url: `http://127.0.0.1:${port}`, token, details: true },
        version: 'teste',
        agents: () => [local],
        roomName: () => 'loja',
        subscribe: () => () => {},
        booting: () => false,
      });
    const bad = mk('errado');
    await bad.flush();
    expect(bad.state).toBe('failing');
    expect(bad.lastError).toMatch(/401/);
    const good = mk('tok-ana');
    await good.flush();
    expect(good.state).toBe('ok');
    expect(h.office.get('relay:ana:c:9')).toMatchObject({ name: 'Marina', status: 'working' });
    // Sem mudança, nada é reenviado fora do heartbeat.
    let sent = 0;
    const counted = new RelayUplink({
      config: { url: 'http://127.0.0.1:1', token: 'x', details: true },
      version: 'teste',
      agents: () => [local],
      roomName: () => 'loja',
      subscribe: () => () => {},
      booting: () => false,
      send: async (_p: RelayPacket) => {
        sent++;
        return { status: 200 };
      },
    });
    await counted.flush();
    await counted.flush();
    expect(sent).toBe(1);
  });
});
