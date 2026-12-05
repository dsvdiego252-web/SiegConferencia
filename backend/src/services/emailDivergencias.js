import { supabase } from './supabaseClient.js';
import { listarClientes } from './clientsStore.js';
import { linhaParaDocumento, cacheDocumentosDisponivel } from './documentCache.js';
import { resolverDataCorteReforma } from './reformaTributariaAnalyzer.js';
import { classificarOperacao } from './xmlParser.js';
import { validarDocumento } from '../tax-engine/math-validation/mathValidator.js';
import { validarReformaDocumento } from '../tax-engine/rtc-xml-validator/validarReformaXml.js';
import { conferirIcmsDocumento } from '../tax-engine/icms-engine/conferirIcms.js';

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
  return { status: 'ok', desde: desdeISO, documentosAnalisados, totalClientes: clientes.length, empresas };
}

function linhaTexto(empresa, d) {
  const notas = d.notas.slice(0, LIMITE_NUMEROS_POR_LINHA).join(', ') + (d.notas.length > LIMITE_NUMEROS_POR_LINHA ? ` e mais ${d.notas.length - LIMITE_NUMEROS_POR_LINHA}` : '');
  const qtd = d.notas.length === 1 ? '1 nota' : `${d.notas.length} notas`;
  return `${empresa.nome}: foi encontrada divergência de ${d.descricao} no dia ${formatarDia(d.dia)} (${qtd}: ${notas})`;
}

export function montarEmail(resumo) {
  const dataRef = formatarDia(hojeBrasilia());
  if (!resumo.empresas.length) {
    const texto = `Nenhuma divergência encontrada nos ${resumo.documentosAnalisados} documentos conferidos nas últimas ${JANELA_HORAS} horas.`;
    return { assunto: `Conferência Fiscal ${dataRef}: nenhuma divergência`, texto, html: `<p>${escaparHtml(texto)}</p>` };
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
    assunto: `Conferência Fiscal ${dataRef}: ${totalEmpresas} ${totalEmpresas === 1 ? 'empresa' : 'empresas'} com divergências`,
    texto: `${cabecalho}\n\n${linhas.join('\n')}\n${rodape}`,
    html:
      `<div style="font-family:Arial,sans-serif;color:#1f2430;font-size:14px">` +
      `<p>${escaparHtml(cabecalho)}</p>${blocosHtml.join('')}` +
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
