// Entrada do escritório compartilhado no Habblaud central:
//
//   POST /api/relay/push   Authorization: Bearer <token do membro>   corpo: RelayPacket (shared/relay.ts)
//     200 {ok: true, agents}  |  400 {error} pacote inválido  |  401 {error} token desconhecido  |  405  |  413  |  415
//
// Atendida antes do login da porta remota (http/remote.ts): quem manda é um servidor, não um navegador, e o token do
// membro é a credencial. Só existe com HABBLAUD_RELAY_HUB=1; sem isso a rota cai no 404 de sempre.
import type { IncomingMessage, ServerResponse } from 'node:http';
import { parseRelayPacket, RELAY_MAX_BODY, RELAY_PUSH_PATH, RelayPacketError } from '../../shared/relay';
import { tr } from '../../shared/i18n';
import { HttpError, readJson, sendJson } from '../http/app';
import { errMsg, log } from '../log';
import type { RelayMembers } from './members';
import type { RelaySource } from './source';

function bearer(req: IncomingMessage): string | undefined {
  const h = req.headers.authorization;
  const m = typeof h === 'string' ? /^Bearer\s+(\S+)\s*$/i.exec(h) : null;
  return m?.[1];
}

/** Devolve um handler que atende POST /api/relay/push (true) ou deixa passar (false). */
export function createRelayRoute(deps: { members: RelayMembers; source: RelaySource }): (req: IncomingMessage, res: ServerResponse, path: string) => boolean {
  return (req, res, path) => {
    if (path !== RELAY_PUSH_PATH) return false;
    if (req.method !== 'POST') {
      req.resume();
      res.setHeader('Allow', 'POST');
      sendJson(res, 405, { error: tr('método não permitido') });
      return true;
    }
    const member = deps.members.authenticate(bearer(req));
    if (!member) {
      req.resume();
      sendJson(res, 401, { error: tr('token do escritório compartilhado desconhecido (confira o HABBLAUD_RELAY_TOKEN)') });
      return true;
    }
    readJson(req, RELAY_MAX_BODY)
      .then((raw) => {
        const packet = parseRelayPacket(raw);
        deps.source.applyPacket(member, packet);
        sendJson(res, 200, { ok: true, agents: packet.agents.length });
      })
      .catch((err) => {
        if (res.headersSent) return;
        if (err instanceof RelayPacketError) {
          log.warnOnce(`relay-bad:${member.id}:${err.message}`, tr('Escritório compartilhado: pacote de {0} recusado ({1}).', [member.name, err.message]));
          sendJson(res, 400, { error: err.message });
        } else if (err instanceof HttpError) sendJson(res, err.status, { error: err.message });
        else {
          log.warn(tr('Escritório compartilhado: falha ao aplicar o pacote de {0} ({1}).', [member.name, errMsg(err)]));
          sendJson(res, 500, { error: tr('erro interno') });
        }
      });
    return true;
  };
}
