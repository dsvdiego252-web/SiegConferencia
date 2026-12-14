import { supabase, supabaseDisponivel as estadoDisponivel } from './supabaseClient.js';

// Estado (linha única, id=1) da sincronização noturna — permite retomar de
// onde parou entre execuções encadeadas (ver routes/cron.js) e entre
// diferentes noites, sem depender de nenhuma memória de processo.
export { estadoDisponivel };

export async function obterEstado() {
  const { data, error } = await supabase.from('sync_noturno_estado').select('*').eq('id', 1).maybeSingle();
  if (error) throw new Error(`Falha ao ler estado da sincronização noturna: ${error.message}`);
  return data;
}

export async function salvarEstado(estado) {
  const { error } = await supabase.from('sync_noturno_estado').upsert({ id: 1, ...estado, atualizado_em: new Date().toISOString() });
  if (error) throw new Error(`Falha ao gravar estado da sincronização noturna: ${error.message}`);
}

// ---------------------------------------------------------------------------
// Saúde da busca automática — pra avisar por e-mail quando a SIEG para de
// responder (ex.: API Key expirada), em vez de o erro ficar só no log.
// Colunas na mesma linha id=1 (ultimo_sucesso_em, ultima_falha,
// falhas_consecutivas, alerta_enviado_em), atualizadas só por aqui —
// salvarEstado não as toca (upsert só grava as colunas que recebe).

// Falhas seguidas (sem nenhum sucesso no meio) antes de mandar o alerta —
// evita alarme por uma instabilidade isolada da SIEG.
export const FALHAS_PARA_ALERTA = 5;

export async function obterSaudeBusca() {
  const { data, error } = await supabase
    .from('sync_noturno_estado')
    .select('ultimo_sucesso_em, ultima_falha, falhas_consecutivas, alerta_enviado_em')
    .eq('id', 1)
    .maybeSingle();
  if (error) throw new Error(`Falha ao ler saúde da busca automática: ${error.message}`);
  return data || { ultimo_sucesso_em: null, ultima_falha: null, falhas_consecutivas: 0, alerta_enviado_em: null };
}

async function gravarSaude(campos) {
  const { error } = await supabase.from('sync_noturno_estado').upsert({ id: 1, ...campos });
  if (error) throw new Error(`Falha ao gravar saúde da busca automática: ${error.message}`);
}

/** Uma busca na SIEG deu certo. Devolve a saúde anterior (pra saber se havia alerta em aberto). */
export async function registrarSucessoBusca() {
  const anterior = await obterSaudeBusca();
  await gravarSaude({ ultimo_sucesso_em: new Date().toISOString(), falhas_consecutivas: 0, alerta_enviado_em: null });
  return anterior;
}

/** Uma busca na SIEG falhou. Devolve a saúde já atualizada. */
export async function registrarFalhaBusca(mensagem) {
  const anterior = await obterSaudeBusca();
  const atual = {
    ultima_falha: { mensagem: String(mensagem).slice(0, 500), em: new Date().toISOString() },
    falhas_consecutivas: (anterior.falhas_consecutivas || 0) + 1,
  };
  await gravarSaude(atual);
  return { ...anterior, ...atual };
}

export async function marcarAlertaEnviado() {
  await gravarSaude({ alerta_enviado_em: new Date().toISOString() });
}
