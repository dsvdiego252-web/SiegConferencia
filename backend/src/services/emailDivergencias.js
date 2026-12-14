import { supabase } from './supabaseClient.js';
import { listarClientes } from './clientsStore.js';
import { linhaParaDocumento, cacheDocumentosDisponivel } from './documentCache.js';
import { resolverDataCorteReforma } from './reformaTributariaAnalyzer.js';
import { classificarOperacao } from './xmlParser.js';
import { validarDocumento } from '../tax-engine/math-validation/mathValidator.js';
import { validarReformaDocumento } from '../tax-engine/rtc-xml-validator/validarReformaXml.js';
import { conferirIcmsDocumento } from '../tax-engine/icms-engine/conferirIcms.js';
import { obterSaudeBusca } from './syncNoturnoEstado.js';

// Resumo diário de divergências por e-mail (via Resend — ver enviarEmail).
//
// Quais documentos entram: os gravados/atualizados no cache nas últimas
// JANELA_HORAS (a sincronização automática regrava o dia anterior depois da
// meia-noite, e qualquer dia baixado de novo depois também volta a ser
// gravado), emitidos antes de hoje — o dia de hoje ainda está em andamento e
// entra no e-mail do dia seguinte. Sem estado guardado: se um envio falhar,
// o próximo não repete o período perdido.
//
// Mesmos motores do painel (painelBuilder.js), mas só o que é divergência
// confirmada — arredondamento de centavo e "revisão manual" ficam de fora,
// pra o e-mail apontar só o que precisa de ação.

const JANELA_HORAS = 24;
// Sem nenhuma busca bem-sucedida há esse tempo, o e-mail diário avisa que a
// busca automática parou, mesmo sem erro registrado (ex.: Cron parado).
const HORAS_SEM_SUCESSO_PARA_AVISO = 6;
const TAMANHO_PAGINA = 1000;
const LIMITE_NUMEROS_POR_LINHA = 10;

const ROTULO_TIPO = {
  base_icms: 'base de cálculo do ICMS maior que o valor do item',
  icms: 'ICMS/CFOP/CST',
  calculo: 'cálculo (valores do documento não batem com a soma dos itens)',
  reforma: 'Reforma Tributária (IBS/CBS)',
};
const ORDEM_TIPO = ['base_icms', 'icms', 'calculo', 'reforma'];

function hojeBrasilia() {
  const agora = new Date(Date.now() - 3 * 60 * 60 * 1000); // UTC-3, sem horário de verão
  return agora.toISOString().slice(0, 10);
}

function formatarDia(dia) {
  const [a, m, d] = String(dia).split('-');
  return `${d}/${m}/${a}`;
}

function escaparHtml(texto) {
  return String(texto ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
}

async function documentosRecentesDoCliente(cnpj, desdeISO, antesDoDia) {
  const todos = [];
  let offset = 0;
  for (;;) {
    const { data, error } = await supabase
      .from('documentos_fiscais')
      .select('*')
      .or(`emit_cnpj.eq.${cnpj},dest_cnpj.eq.${cnpj}`)
      .gte('atualizado_em', desdeISO)
      .lt('data_emissao_dia', antesDoDia)
      .order('chave')
      .range(offset, offset + TAMANHO_PAGINA - 1);
    if (error) throw new Error(`Falha ao ler documentos recentes no Supabase: ${error.message}`);
    todos.push(...(data || []).map(linhaParaDocumento));
    if (!data || data.length < TAMANHO_PAGINA) break;
    offset += TAMANHO_PAGINA;
  }
  return todos;
}

// Tipos de divergência confirmada de um documento (um documento pode ter
// mais de um tipo ao mesmo tempo).
export function tiposDeDivergencia(doc, cliente, dataCorteReforma) {
  const tipos = new Set();

  const operacao = classificarOperacao(doc, cliente.cnpj);
  const icms = conferirIcmsDocumento(doc, operacao, cliente.regimeTributario, cliente.atividade, cliente.regimesEspeciais);
  for (const item of icms.itens) {
    for (const d of item.conferencia.divergencias) tipos.add(d.motor === 'icms_base' ? 'base_icms' : 'icms');
  }

  if (validarDocumento(doc).status === 'DIVERGENCIA_CALCULO') tipos.add('calculo');

  const rtc = validarReformaDocumento(doc, dataCorteReforma);
  if (rtc.status === 'DIVERGENTE' || rtc.status === 'TOTAL_REFORMA_DIVERGENTE') tipos.add('reforma');

  return tipos;
}

/**
 * Monta o resumo: por cliente, por tipo de divergência e por dia, quais
 * notas. Só clientes com pelo menos uma divergência aparecem.
 */
export async function montarResumoDivergencias({ agora = new Date() } = {}) {
  if (!cacheDocumentosDisponivel) {
    return { status: 'ignorado', motivo: 'Supabase não configurado.' };
  }

  const desdeISO = new Date(agora.getTime() - JANELA_HORAS * 60 * 60 * 1000).toISOString();
  const hoje = hojeBrasilia();
  const dataCorteReforma = resolverDataCorteReforma();
  const clientes = await listarClientes();

  const empresas = [];
  let documentosAnalisados = 0;

  for (const cliente of clientes) {
    const docs = (await documentosRecentesDoCliente(cliente.cnpj, desdeISO, hoje)).filter((d) => !d.cancelada && d.itens.length);
    documentosAnalisados += docs.length;

    // tipo -> dia -> números das notas
    const porTipo = new Map();
    for (const doc of docs) {
      let tipos;
      try {
        tipos = tiposDeDivergencia(doc, cliente, dataCorteReforma);
      } catch (err) {
        console.error(`E-mail de divergências: falha ao conferir ${doc.chave}: ${err.message}`);
        continue;
      }
      const dia = String(doc.dataEmissao || '').slice(0, 10);
      for (const tipo of tipos) {
        if (!porTipo.has(tipo)) porTipo.set(tipo, new Map());
        const porDia = porTipo.get(tipo);
        if (!porDia.has(dia)) porDia.set(dia, []);
        porDia.get(dia).push(`${doc.tipoDocumento} ${doc.numero}`);
      }
    }

    if (!porTipo.size) continue;
    const divergencias = [];
    for (const tipo of ORDEM_TIPO) {
      const porDia = porTipo.get(tipo);
      if (!porDia) continue;
      for (const dia of [...porDia.keys()].sort()) {
        divergencias.push({ tipo, descricao: ROTULO_TIPO[tipo], dia, notas: porDia.get(dia) });
      }
    }
    empresas.push({ cnpj: cliente.cnpj, nome: cliente.nome, divergencias });
  }

  empresas.sort((a, b) => a.nome.localeCompare(b.nome, 'pt-BR'));
  let saudeBusca = null;
  try {
    saudeBusca = await obterSaudeBusca();
  } catch (err) {
    console.error('E-mail de divergências: falha ao ler saúde da busca:', err.message);
  }
  return { status: 'ok', desde: desdeISO, documentosAnalisados, totalClientes: clientes.length, empresas, saudeBusca };
}

function linhaTexto(empresa, d) {
  const notas = d.notas.slice(0, LIMITE_NUMEROS_POR_LINHA).join(', ') + (d.notas.length > LIMITE_NUMEROS_POR_LINHA ? ` e mais ${d.notas.length - LIMITE_NUMEROS_POR_LINHA}` : '');
  const qtd = d.notas.length === 1 ? '1 nota' : `${d.notas.length} notas`;
  return `${empresa.nome}: foi encontrada divergência de ${d.descricao} no dia ${formatarDia(d.dia)} (${qtd}: ${notas})`;
}

function formatarDataHora(iso) {
  if (!iso) return 'nunca';
  const d = new Date(new Date(iso).getTime() - 3 * 60 * 60 * 1000).toISOString();
  return `${formatarDia(d.slice(0, 10))} às ${d.slice(11, 16)}`;
}

// Traduz o erro técnico da SIEG numa explicação com o que fazer.
export function explicarFalhaBusca(mensagem) {
  const m = String(mensagem || '');
  if (/API Key expirada/i.test(m)) {
    return 'A chave de acesso à SIEG (API Key) expirou. Gere uma nova na SIEG (Minha Conta → Integrações API SIEG), atualize a variável SIEG_API_KEY na Vercel e faça Redeploy.';
  }
  if (/\b(401|403)\b/.test(m) || /JWT/i.test(m)) {
    return 'A SIEG recusou o acesso. Confira as credenciais da SIEG (SIEG_CLIENT_ID, SIEG_SECRET_KEY e SIEG_API_KEY) nas variáveis de ambiente da Vercel.';
  }
  if (/\b429\b/.test(m)) return 'A SIEG está limitando o número de requisições. Normalmente se resolve sozinho.';
  if (/\b5\d\d\b|sem resposta|timeout|ECONN/i.test(m)) return 'A SIEG está instável ou fora do ar. Normalmente se resolve sozinho.';
  return 'Erro inesperado na busca da SIEG. Veja os logs da Vercel para detalhes.';
}

/**
 * Problema atual da busca automática (ou null se está tudo bem): falhas
 * seguidas sem nenhum sucesso, ou nenhum sucesso há várias horas.
 */
export function problemaDaBusca(saude, agora = new Date()) {
  if (!saude) return null;
  if ((saude.falhas_consecutivas || 0) >= 1 && saude.ultima_falha) {
    return {
      titulo: 'A busca automática de documentos na SIEG está com erro',
      detalhe: `${saude.falhas_consecutivas} tentativa(s) seguida(s) falharam. Última falha em ${formatarDataHora(saude.ultima_falha.em)}: ${saude.ultima_falha.mensagem}`,
      oQueFazer: explicarFalhaBusca(saude.ultima_falha.mensagem),
      ultimoSucesso: formatarDataHora(saude.ultimo_sucesso_em),
    };
  }
  const horasSemSucesso = saude.ultimo_sucesso_em ? (agora - new Date(saude.ultimo_sucesso_em)) / 3_600_000 : null;
  if (horasSemSucesso !== null && horasSemSucesso >= HORAS_SEM_SUCESSO_PARA_AVISO) {
    return {
      titulo: 'A busca automática de documentos parece parada',
      detalhe: `Nenhuma busca na SIEG deu certo nas últimas ${Math.floor(horasSemSucesso)} horas, sem erro registrado.`,
      oQueFazer: 'Confira se os agendamentos (Cron Jobs) do projeto estão ativos na Vercel e veja os logs.',
      ultimoSucesso: formatarDataHora(saude.ultimo_sucesso_em),
    };
  }
  return null;
}

function blocoProblema(problema) {
  const texto = `⚠ ${problema.titulo}\n${problema.detalhe}\nO que fazer: ${problema.oQueFazer}\nÚltima busca que deu certo: ${problema.ultimoSucesso}.\nEnquanto isso, nenhuma nota nova é baixada, e este resumo pode não mostrar divergências que existem.`;
  const html =
    `<div style="border:2px solid #d64545;background:#fdecec;border-radius:8px;padding:12px 14px;margin-bottom:16px">` +
    `<strong style="color:#b42318">⚠ ${escaparHtml(problema.titulo)}</strong>` +
    `<p style="margin:6px 0">${escaparHtml(problema.detalhe)}</p>` +
    `<p style="margin:6px 0"><strong>O que fazer:</strong> ${escaparHtml(problema.oQueFazer)}</p>` +
    `<p style="margin:6px 0;color:#6b7280">Última busca que deu certo: ${escaparHtml(problema.ultimoSucesso)}. Enquanto isso, nenhuma nota nova é baixada, e este resumo pode não mostrar divergências que existem.</p></div>`;
  return { texto, html };
}

/** E-mail enviado na hora em que a busca começa a falhar seguidamente. */
export function montarEmailAlertaBusca(saude) {
  const problema = problemaDaBusca(saude);
  const bloco = blocoProblema(problema);
  return {
    assunto: `⚠ Conferência Fiscal — ${problema.titulo}`,
    texto: `${bloco.texto}\n\nVocê recebe outro e-mail quando a busca voltar a funcionar.`,
    html: `<div style="font-family:Arial,sans-serif;color:#1f2430;font-size:14px">${bloco.html}<p>Você recebe outro e-mail quando a busca voltar a funcionar.</p></div>`,
  };
}

/** E-mail enviado quando a busca volta a funcionar depois de um alerta. */
export function montarEmailBuscaNormalizada(saudeAnterior) {
  const desde = formatarDataHora(saudeAnterior?.ultimo_sucesso_em);
  const texto = `A busca automática de documentos na SIEG voltou a funcionar. Ela estava parada desde ${desde}. Os dias de ontem, anteontem e hoje são baixados de novo automaticamente; para dias mais antigos que ficaram sem busca, abra o período no painel.`;
  return {
    assunto: '✅ Conferência Fiscal: a busca automática voltou a funcionar',
    texto,
    html: `<div style="font-family:Arial,sans-serif;color:#1f2430;font-size:14px"><p>${escaparHtml(texto)}</p></div>`,
  };
}

export function montarEmail(resumo) {
  const dataRef = formatarDia(hojeBrasilia());
  const problema = problemaDaBusca(resumo.saudeBusca);
  const aviso = problema ? blocoProblema(problema) : null;
  const prefixoAssunto = problema ? '⚠ ' : '';
  if (!resumo.empresas.length) {
    const texto = `Nenhuma divergência encontrada nos ${resumo.documentosAnalisados} documentos conferidos nas últimas ${JANELA_HORAS} horas.`;
    return {
      assunto: `${prefixoAssunto}Conferência Fiscal ${dataRef}: ${problema ? 'busca automática com problema' : 'nenhuma divergência'}`,
      texto: aviso ? `${aviso.texto}\n\n${texto}` : texto,
      html: `<div style="font-family:Arial,sans-serif;color:#1f2430;font-size:14px">${aviso ? aviso.html : ''}<p>${escaparHtml(texto)}</p></div>`,
    };
  }

  const linhas = [];
  const blocosHtml = [];
  for (const empresa of resumo.empresas) {
    const linhasEmpresa = empresa.divergencias.map((d) => linhaTexto(empresa, d));
    linhas.push(...linhasEmpresa, '');
    blocosHtml.push(
      `<h3 style="margin:18px 0 6px;font-size:15px">${escaparHtml(empresa.nome)} <span style="color:#6b7280;font-weight:normal">(${escaparHtml(empresa.cnpj)})</span></h3>` +
        `<ul style="margin:0;padding-left:20px">${linhasEmpresa.map((l) => `<li style="margin:3px 0">${escaparHtml(l)}</li>`).join('')}</ul>`
    );
  }
  const totalEmpresas = resumo.empresas.length;
  const cabecalho = `${totalEmpresas} ${totalEmpresas === 1 ? 'empresa com divergência' : 'empresas com divergências'} nos ${resumo.documentosAnalisados} documentos conferidos nas últimas ${JANELA_HORAS} horas.`;
  const rodape = 'Abra a Conferência Fiscal no painel para ver os detalhes de cada nota.';
  return {
    assunto: `${prefixoAssunto}Conferência Fiscal ${dataRef}: ${totalEmpresas} ${totalEmpresas === 1 ? 'empresa' : 'empresas'} com divergências`,
    texto: `${aviso ? `${aviso.texto}\n\n` : ''}${cabecalho}\n\n${linhas.join('\n')}\n${rodape}`,
    html:
      `<div style="font-family:Arial,sans-serif;color:#1f2430;font-size:14px">` +
      `${aviso ? aviso.html : ''}<p>${escaparHtml(cabecalho)}</p>${blocosHtml.join('')}` +
      `<p style="margin-top:20px;color:#6b7280">${escaparHtml(rodape)}</p></div>`,
  };
}

export function emailConfigurado() {
  return Boolean(process.env.RESEND_API_KEY && process.env.EMAIL_DIVERGENCIAS);
}

export async function enviarEmail({ assunto, texto, html }) {
  const destinatarios = String(process.env.EMAIL_DIVERGENCIAS || '').split(',').map((e) => e.trim()).filter(Boolean);
  const resposta = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: { Authorization: `Bearer ${process.env.RESEND_API_KEY}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      // Sem domínio próprio verificado no Resend, o remetente precisa ser
      // o endereço de testes deles — e o envio só chega ao e-mail da conta.
      from: process.env.EMAIL_REMETENTE || 'Conferência Fiscal <onboarding@resend.dev>',
      to: destinatarios,
      subject: assunto,
      text: texto,
      html,
    }),
  });
  const corpo = await resposta.json().catch(() => ({}));
  if (!resposta.ok) throw new Error(`Resend recusou o envio (${resposta.status}): ${corpo.message || JSON.stringify(corpo)}`);
  return { id: corpo.id, destinatarios };
}
