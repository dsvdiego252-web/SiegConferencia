import { Router } from 'express';
import { waitUntil } from '@vercel/functions';
import { listarClientes } from '../services/clientsStore.js';
import { listarCombos, chaveCombo, buscarCombo, mesclarDocumentos } from '../services/documentsService.js';
import { registrarSincronizacao, cacheDocumentosDisponivel } from '../services/documentCache.js';
import { obterEstado, salvarEstado, estadoDisponivel, registrarSucessoBusca, registrarFalhaBusca, marcarAlertaEnviado, FALHAS_PARA_ALERTA } from '../services/syncNoturnoEstado.js';
import { auditarDocumentosFiscais } from '../services/dataAudit.js';
import { relatorioNcmSemRegra } from '../services/ncmCoverageReport.js';
import { gerarPainelConsolidado, buscarDocumentosConsolidado } from '../services/painelConsolidado.js';
import { auditarMotorTributario } from '../services/motorTributarioAudit.js';
import { montarResumoDivergencias, montarEmail, enviarEmail, emailConfigurado, montarEmailAlertaBusca, montarEmailBuscaNormalizada } from '../services/emailDivergencias.js';
import { supabase } from '../services/supabaseClient.js';
import { gerarCadastroProdutos } from '../services/productCatalogService.js';
import { resolverPeriodo } from '../services/dateUtils.js';
import { processarUmPasso, ORCAMENTO_MS as ORCAMENTO_MS_PAINEL } from '../services/painelSearchService.js';
import { cacheDisponivel as painelCacheDisponivel, lerCache, marcarProcessamentoEmFundo, MAX_TENTATIVAS_FUNDO, salvarErro as salvarErroPainel } from '../services/painelCache.js';

export const cronRouter = Router();

// A função roda com maxDuration de 300s (vercel.json, Fluid Compute). Cada
// execução da busca automática trabalha até 240s e deixa 60s de folga para
// terminar a página em andamento, gravar no banco e salvar o progresso.
const ORCAMENTO_MS = 240_000;

// Salvaguarda contra um loop indefinido (ex.: bug que impede o progresso de
// avançar) — nesse número de execuções encadeadas a rodada é abortada e
// marcada com erro, em vez de ficar chamando a si mesma pra sempre.
const MAX_INVOCACOES_ENCADEADAS = 300;

// Uma trava "rodando" que nunca terminou (ex.: a função caiu no meio, ou a
// chamada encadeada falhou em sair) fica abandonada depois desse tempo sem
// NENHUMA atualização (ver atualizado_em, não iniciado_em, abaixo), liberando
// uma nova rodada em vez de travar pra sempre.
//
// Esse valor costumava ser 6 horas E comparado contra `iniciado_em` (o
// início da rodada, não a última atualização) — ou seja, mesmo uma rodada
// saudável, avançando normalmente a cada invocação encadeada (a cada
// 15min, pelo cron da Vercel, ou mais rápido via waitUntil), era destruída
// e reiniciada do zero assim que completasse 6h de idade, mesmo sem nunca
// ter travado de verdade. Como a janela noturna inteira (22h–6h) tem só
// 8h, isso fazia a rodada da noite ser jogada fora perto do fim, sobrando
// só ~2h de trabalho de verdade antes da janela fechar — explicava
// clientes de alto volume nunca conseguirem ficar em dia sozinhos. Agora
// mede contra a última atualização de verdade (atualizado_em), que uma
// rodada saudável refresca a cada invocação — só uma rodada REALMENTE
// parada (sem nenhum progresso) por esse tempo é considerada abandonada.
const TRAVA_ABANDONADA_MS = 6 * 60 * 1000;

function diaOffset(offsetDias) {
  const data = new Date();
  data.setUTCDate(data.getUTCDate() - offsetDias);
  return data.toISOString().slice(0, 10);
}

// Ontem, anteontem e hoje: a janela que a sincronização automática mantém
// sempre em dia, até cada dia passar da janela de estabilidade (ver
// documentCache.js) e virar cache permanente sozinho. Ontem fica em
// primeiro porque é ele que identifica a rodada (data_alvo) — a rodada
// recomeça quando o dia vira. Hoje nunca conta como cacheado, então é
// baixado de novo a cada volta do rodízio — é o que faz notas do dia
// aparecerem ao longo do dia, sem esperar a noite.
function diasAlvo() {
  return [diaOffset(1), diaOffset(2), diaOffset(0)];
}

// A sincronização roda 24 horas por dia. A SIEG é compartilhada por todos
// (mesma API Key, limite de 2 requisições/minuto, controlado de forma
// global via sieg_rate_limit) — então, quando alguém está com uma busca do
// painel em andamento, a sincronização automática cede a vez: não encadeia
// a próxima execução e volta no próximo disparo do Cron (de hora em hora),
// em vez de dividir a cota e deixar a busca de quem está na tela mais lenta.
const BUSCA_PAINEL_ATIVA_MS = 3 * 60 * 1000;

async function buscaDoPainelEmAndamento() {
  try {
    const limite = new Date(Date.now() - BUSCA_PAINEL_ATIVA_MS).toISOString();
    const { count, error } = await supabase
      .from('painel_cache')
      .select('cnpj', { count: 'exact', head: true })
      .eq('status', 'buscando')
      .gte('atualizado_em', limite);
    if (error) throw error;
    return (count || 0) > 0;
  } catch (err) {
    console.error('Falha ao verificar busca do painel em andamento:', err.message);
    return false;
  }
}

// Com 40+ clientes x 2 dias, uma única janela noturna (~8h) não dá conta de
// todo mundo (o limite de 2 req/min da SIEG é compartilhado, e um cliente de
// alto volume sozinho pode consumir várias invocações inteiras — ver
// combos_concluidos/combo_parcial abaixo). Girar o ponto de partida por um
// cálculo baseado no dia corrido (como era antes) não garante nada: se uma
// rodada não termina a tempo, a rodada seguinte começa de novo num ponto
// pseudo-aleatório, sem relação com onde a anterior parou — um cliente
// específico podia ficar sempre "atrás" de clientes pesados e nunca ser
// alcançado de fato. cursor_global, em vez disso, é persistido pra sempre
// (nunca reseta com a troca de dia-alvo) e avança exatamente pelo número de
// cliente+dia realmente concluídos a cada invocação — cada rodada nova
// começa de offset_inicial = cursor_global % totalUnidades, continuando o
// rodízio de onde a última invocação (de qualquer rodada, terminada ou não)
// parou. Isso garante que, ao longo de sucessivas noites, a fila dá a volta
// completa por todos os clientes antes de repetir alguém.
function calcularOffsetInicial(cursorGlobal, totalUnidades) {
  if (!totalUnidades) return 0;
  return cursorGlobal % totalUnidades;
}

// Registra o resultado de uma busca na SIEG e manda e-mail de alerta (na
// hora em que a busca passa a falhar seguidamente) ou de normalização
// (quando volta a funcionar depois de um alerta). Nunca derruba a
// sincronização — falha aqui só vai pro log.
async function acompanharSaudeBusca(erro) {
  try {
    if (!erro) {
      const anterior = await registrarSucessoBusca();
      if (anterior.alerta_enviado_em && emailConfigurado()) {
        await enviarEmail(montarEmailBuscaNormalizada(anterior));
      }
      return;
    }
    const saude = await registrarFalhaBusca(erro.message);
    if (saude.falhas_consecutivas >= FALHAS_PARA_ALERTA && !saude.alerta_enviado_em && emailConfigurado()) {
      await enviarEmail(montarEmailAlertaBusca(saude));
      await marcarAlertaEnviado();
      console.error(`Alerta de busca automática enviado por e-mail: ${erro.message}`);
    }
  } catch (err) {
    console.error('Falha ao acompanhar a saúde da busca automática:', err.message);
  }
}

cronRouter.get('/sincronizar-noturno', async (req, res) => {
  if (process.env.CRON_SECRET) {
    const auth = req.headers.authorization || '';
    if (auth !== `Bearer ${process.env.CRON_SECRET}`) {
      return res.status(401).json({ erro: 'Não autorizado.' });
    }
  }

  if (!estadoDisponivel || !cacheDocumentosDisponivel) {
    return res.json({ status: 'ignorado', motivo: 'Supabase não configurado — cache permanente desligado.' });
  }

  const dias = diasAlvo();
  const clientes = await listarClientes();
  const combos = listarCombos();
  const totalUnidades = clientes.length * dias.length;

  if (!totalUnidades) {
    return res.json({ status: 'concluido', motivo: 'Nenhum cliente cadastrado.' });
  }

  let estado = await obterEstado();
  const agoraISO = new Date().toISOString();
  const cursorGlobalAtual = estado?.cursor_global ?? 0;

  const rodadaAntigaAbandonada =
    estado?.status === 'rodando' && estado.atualizado_em && Date.now() - new Date(estado.atualizado_em).getTime() > TRAVA_ABANDONADA_MS;

  // Uma rodada abandonada (a corrente de execuções quebrou no meio) é RETOMADA
  // de onde parou, e não recomeçada: antes, cada disparo do agendamento voltava
  // para o mesmo cliente e a busca nunca saía do lugar.
  const precisaComecarDeNovo = !estado || estado.status !== 'rodando' || estado.data_alvo !== dias[0];

  // Disparo do agendamento enquanto a corrente ainda está viva: não roda em
  // paralelo com ela (as duas pegariam o mesmo cliente ao mesmo tempo).
  const encadeada = req.headers['x-sync-encadeado'] === '1';
  if (!encadeada && !precisaComecarDeNovo && !rodadaAntigaAbandonada) {
    return res.json({ status: 'ja_em_andamento', visitados: estado.visitados, totalUnidades });
  }
  if (!precisaComecarDeNovo && rodadaAntigaAbandonada) {
    console.error(`Sincronização: retomando rodada interrompida (execução ${estado.invocacoes}, ${estado.visitados} de ${totalUnidades} unidades).`);
    estado = { ...estado, invocacoes: 0 };
  }

  if (precisaComecarDeNovo) {
    estado = {
      data_alvo: dias[0],
      offset_inicial: calcularOffsetInicial(cursorGlobalAtual, totalUnidades),
      visitados: 0,
      combos_concluidos: [],
      combo_parcial: null,
      status: 'rodando',
      iniciado_em: agoraISO,
      invocacoes: 0,
      cursor_global: cursorGlobalAtual,
    };
  }

  if ((estado.invocacoes || 0) >= MAX_INVOCACOES_ENCADEADAS) {
    await salvarEstado({ ...estado, status: 'erro' });
    return res.json({ status: 'erro', motivo: 'Excedeu o limite de execuções encadeadas nesta rodada.' });
  }

  const prazoFinal = Date.now() + ORCAMENTO_MS;
  let visitados = estado.visitados;
  let combosConcluidos = new Set(estado.combos_concluidos || []);
  let comboParcial = estado.combo_parcial || null;
  let processados = 0;

  while (visitados < totalUnidades && Date.now() < prazoFinal) {
    const posicao = (estado.offset_inicial + visitados) % totalUnidades;
    const cliente = clientes[Math.floor(posicao / dias.length)];
    const dia = dias[posicao % dias.length];

    // Mesma lógica de retomada de painel.js: um combo (tipo x direção) com
    // bastante volume (ex.: NFCe de venda de uma farmácia) pode precisar de
    // várias páginas — mais do que cabe no orçamento de uma única invocação,
    // já que o rate limit real da SIEG (2/min, ~31s entre chamadas) permite
    // pouco mais de 1 página por chamada. Sem guardar `proximoSkip` entre
    // invocações, cada tentativa reiniciava esse combo do zero e ele nunca
    // terminava — era por isso que clientes de alto volume paravam de
    // aparecer atualizados um dia e nunca mais avançavam.
    for (const combo of combos) {
      const chave = chaveCombo(combo);
      if (combosConcluidos.has(chave)) continue;
      if (Date.now() >= prazoFinal) break;

      const emAndamento = comboParcial && comboParcial.chave === chave;
      const skipInicial = emAndamento ? comboParcial.proximoSkip : 0;
      const docsJaDoCombo = emAndamento ? comboParcial.docs : [];

      try {
        const resultado = await buscarCombo(combo, {
          clienteCnpj: cliente.cnpj,
          dataInicio: dia,
          dataFim: dia,
          skipInicial,
          prazoFinal,
        });
        const docsAtualizados = mesclarDocumentos(docsJaDoCombo, resultado.docs);
        if (!resultado.doCache) await acompanharSaudeBusca(null);
        if (!resultado.completo) {
          comboParcial = { chave, proximoSkip: resultado.proximoSkip, docs: docsAtualizados };
          break;
        }
        combosConcluidos.add(chave);
        comboParcial = null;
        if (!resultado.doCache && docsAtualizados.length) {
          await registrarSincronizacao(cliente.cnpj, combo.xmlType, combo.direcao, dia, dia, docsAtualizados);
        }
      } catch (err) {
        // Uma falha num cliente/combo não pode travar a rodada inteira dos
        // outros — só loga e segue pro próximo (desiste desse combo por
        // agora, tenta de novo quando esse cliente+dia voltar na rotação).
        console.error(`Sincronização noturna: falha em ${cliente.cnpj} ${chave} ${dia}: ${err.message}`);
        await acompanharSaudeBusca(err);
        combosConcluidos.add(chave);
        comboParcial = null;
      }
    }

    // Nem todos os combos desse cliente+dia terminaram dentro do orçamento
    // desta invocação — para aqui (sem avançar `visitados`) pra retomar
    // exatamente esse cliente+dia, do combo em que parou, na próxima chamada.
    if (combosConcluidos.size < combos.length) break;

    visitados += 1;
    combosConcluidos = new Set();
    comboParcial = null;
    processados += 1;
  }

  const concluiu = visitados >= totalUnidades;
  const novoEstado = {
    data_alvo: dias[0],
    offset_inicial: estado.offset_inicial,
    visitados: concluiu ? 0 : visitados,
    combos_concluidos: concluiu ? [] : [...combosConcluidos],
    combo_parcial: concluiu ? null : comboParcial,
    status: concluiu ? 'concluido' : 'rodando',
    iniciado_em: estado.iniciado_em,
    invocacoes: (estado.invocacoes || 0) + 1,
    // Avança pelo número de cliente+dia realmente concluídos nesta
    // invocação (processados), nunca reseta — é o que permite à próxima
    // rodada (mesmo numa noite diferente) continuar o rodízio exatamente
    // de onde esta parou, em vez de recomeçar num ponto desconectado.
    cursor_global: (estado.cursor_global ?? cursorGlobalAtual) + processados,
  };
  await salvarEstado(novoEstado);

  // Aproveita o fim de cada rodada noturna (já dentro do orçamento de tempo
  // de uma invocação de cron, sem custo de uma chamada extra à SIEG) pra
  // rodar o canário de corrupção de CNPJ/NCM — loga no console (visível nos
  // logs da função na Vercel) em vez de travar a resposta por causa disso.
  if (concluiu) {
    auditarDocumentosFiscais()
      .then((resultado) => {
        if (resultado.status === 'concluido' && !resultado.limpo) {
          console.error('Auditoria de dados encontrou corrupção de CNPJ/NCM:', JSON.stringify(resultado.achados));
        }
      })
      .catch((err) => console.error('Falha ao rodar auditoria de dados pós sincronização noturna:', err.message));
  }

  const cedendoParaPainel = !concluiu && (await buscaDoPainelEmAndamento());
  if (!concluiu && !cedendoParaPainel) {
    // Continua sozinha: chama a si mesma pra processar o restante, sem
    // esperar o próximo disparo do Cron (que na Vercel só roda 1x/dia no
    // plano Hobby — não daria conta de mais de cem clientes numa execução
    // só de 45s). waitUntil mantém a função viva até essa chamada
    // terminar de ser enviada, sem atrasar a resposta desta.
    //
    // O projeto tem a Vercel Authentication (SSO) ligada pros domínios
    // *.vercel.app (não tem domínio próprio) — o disparo real do Cron da
    // Vercel passa direto por isso (é reconhecido como infraestrutura da
    // própria Vercel), mas esse fetch daqui é só uma chamada de saída
    // comum: pro muro de autenticação, é indistinguível de qualquer
    // visitante anônimo, e era barrado ali mesmo, antes de chegar no
    // CRON_SECRET (era esse o motivo real da sincronização nunca passar
    // de uma única invocação, mesmo com o waitUntil). O cabeçalho
    // x-vercel-protection-bypass com o "Protection Bypass for Automation"
    // do projeto (exposto automaticamente como
    // VERCEL_AUTOMATION_BYPASS_SECRET) é o jeito oficial da Vercel de
    // liberar esse tipo de chamada automatizada.
    const proximaUrl = `${req.protocol}://${req.get('host')}${req.baseUrl}${req.path}`;
    const headers = process.env.CRON_SECRET ? { Authorization: `Bearer ${process.env.CRON_SECRET}` } : {};
    headers['x-sync-encadeado'] = '1';
    if (process.env.VERCEL_AUTOMATION_BYPASS_SECRET) {
      headers['x-vercel-protection-bypass'] = process.env.VERCEL_AUTOMATION_BYPASS_SECRET;
    }
    // A Vercel corta a corrente com HTTP 508 (loop detectado) depois de umas 5
    // execuções encadeadas; por isso o vercel.json dispara a busca 4x por hora,
    // e cada disparo retoma de onde a corrente anterior parou.
    // Dispara a próxima execução sem esperar ela terminar: só espera 20s para
    // ver se ela foi aceita. Uma recusa rápida (401, 403, 5xx) fica no log;
    // passado esse tempo a próxima já está rodando sozinha.
    waitUntil(
      fetch(proximaUrl, { headers, signal: AbortSignal.timeout(20_000) })
        .then((resposta) => {
          if (!resposta.ok) console.error(`Encadeamento da sincronização recusado: HTTP ${resposta.status}`);
        })
        .catch((err) => {
          if (err.name === 'TimeoutError' || err.name === 'AbortError') return;
          console.error('Falha ao encadear a próxima execução da sincronização noturna:', err.message);
        })
    );
  }

  res.json({
    status: concluiu ? 'concluido' : cedendoParaPainel ? 'pausado_busca_do_painel_em_andamento' : 'continuando',
    processadosNestaChamada: processados,
    visitados,
    totalUnidades,
  });
});

// Resumo diário de divergências por e-mail (Cron da Vercel, de manhã — ver
// vercel.json). ?enviar=0 só devolve o resumo em JSON, sem enviar (pra
// conferir antes). Acesso: Cron (CRON_SECRET) ou sessão de login, ambos já
// checados por exigirSessao em app.js.
cronRouter.get('/email-divergencias', async (req, res) => {
  try {
    const resumo = await montarResumoDivergencias();
    if (resumo.status !== 'ok') return res.json(resumo);
    const email = montarEmail(resumo);
    if (req.query.enviar === '0') return res.json({ ...resumo, email: { assunto: email.assunto, texto: email.texto } });
    if (!emailConfigurado()) {
      return res.json({ status: 'nao_enviado', motivo: 'Defina RESEND_API_KEY e EMAIL_DIVERGENCIAS nas variáveis de ambiente da Vercel.', email: { assunto: email.assunto } });
    }
    const envio = await enviarEmail(email);
    console.log(`E-mail de divergências enviado (${envio.id}) para ${envio.destinatarios.join(', ')}: ${email.assunto}`);
    res.json({ status: 'enviado', assunto: email.assunto, empresas: resumo.empresas.length, documentosAnalisados: resumo.documentosAnalisados });
  } catch (err) {
    console.error('Falha no e-mail de divergências:', err.message);
    res.status(500).json({ status: 'erro', erro: err.message });
  }
});

// Sob demanda (botão "Auditoria de dados" no painel, autenticado pela
// própria sessão de login — exigirSessao em app.js já cobre isso) — não
// depende da sincronização noturna ter rodado.
cronRouter.get('/auditoria-dados', async (req, res) => {
  try {
    const resultado = await auditarDocumentosFiscais();
    res.json(resultado);
  } catch (err) {
    res.status(500).json({ status: 'erro', erro: err.message });
  }
});

// Sob demanda (botão "NCMs sem regra" no painel) — pra priorizar onde
// expandir a base de regras RTC pelos NCMs que os clientes reais de fato
// usam, em vez de tentar cobrir a tabela NCM inteira de uma vez.
cronRouter.get('/relatorio-ncm-sem-regra', async (req, res) => {
  try {
    const resultado = await relatorioNcmSemRegra();
    res.json(resultado);
  } catch (err) {
    res.status(500).json({ status: 'erro', erro: err.message });
  }
});

// Cruza todos os clientes cadastrados de uma vez (só lê o cache permanente,
// nunca busca ao vivo na SIEG) — "quem tem pendência" sem precisar abrir
// cliente por cliente. Ver painelConsolidado.js para os detalhes da janela
// padrão de 30 dias e do porquê de nunca disparar busca ao vivo aqui.
// Aceita "inicio"/"fim" opcionais (mesma convenção de /api/painel) pra
// estender além dos últimos 30 dias — sem isso, o filtro de período da tela
// só conseguia estreitar o que já tinha vindo nos últimos 30 dias.
cronRouter.get('/painel-consolidado', async (req, res) => {
  try {
    const { dataInicio, dataFim } = resolverPeriodo(req.query);
    const resultado = await gerarPainelConsolidado({ dataInicio, dataFim });
    res.json(resultado);
  } catch (err) {
    res.status(500).json({ status: 'erro', erro: err.message });
  }
});

// Documentos de um cliente/dia específico do painel consolidado — clicar
// num dia na tela abre isso em vez de repetir a busca inteira na SIEG,
// já que o cache permanente já tem esses documentos.
cronRouter.get('/painel-consolidado/documentos', async (req, res) => {
  try {
    const { cnpj, dia } = req.query;
    if (!cnpj || !dia) return res.status(400).json({ erro: 'Informe "cnpj" e "dia".' });
    const resultado = await buscarDocumentosConsolidado(cnpj, dia);
    res.json(resultado);
  } catch (err) {
    res.status(500).json({ status: 'erro', erro: err.message });
  }
});

// Sob demanda (botão "Conferência do motor tributário" na aba Auditoria
// Fiscal) — roda a Validação Matemática e o XML_REFORMA_VALIDATOR sobre
// todo o cache permanente, cliente a cliente, só lendo dados já coletados.
cronRouter.get('/auditoria-motor-tributario', async (req, res) => {
  try {
    const resultado = await auditarMotorTributario();
    res.json(resultado);
  } catch (err) {
    res.status(500).json({ status: 'erro', erro: err.message });
  }
});

// Botão "Exportar Cadastros" na Conferência Fiscal — um produto por linha
// (não uma venda/compra por linha), saída e entrada separadas, a partir de
// todo o histórico já cacheado do cliente, nunca busca ao vivo na SIEG.
cronRouter.get('/cadastro-produtos', async (req, res) => {
  try {
    const { cnpj } = req.query;
    if (!cnpj) return res.status(400).json({ erro: 'Informe o parâmetro "cnpj".' });
    const resultado = await gerarCadastroProdutos(cnpj);
    res.json(resultado);
  } catch (err) {
    res.status(500).json({ status: 'erro', erro: err.message });
  }
});

// Continuação em segundo plano de uma busca do painel (ver
// routes/painel.js:dispararContinuacaoEmSegundoPlano) que não coube numa
// única requisição do navegador — avança um passo e, se ainda não
// terminou, encadeia a si mesma de novo (mesmo padrão de
// /sincronizar-noturno), sem depender de nenhum poll do navegador pra
// continuar. Existe porque um cliente de alto volume pode precisar de bem
// mais de uma hora de busca contínua (rate limit real da SIEG: 2
// requisições/minuto) — tempo que nenhuma aba de navegador aguenta ficar
// garantidamente ativa sem interrupção.
//
// Protegida por CRON_SECRET como as outras rotas de /api/cron (ver
// ehChamadaDeCronValida em app.js) — não é pra ser chamada por ninguém
// além da própria automação do projeto.
cronRouter.get('/continuar-painel', async (req, res) => {
  // Calculado JÁ AQUI, antes de qualquer trabalho (ler o cache, gravar o
  // heartbeat) — ver o comentário de processarUmPasso em
  // painelSearchService.js pro motivo: esse trabalho prévio precisa CONSUMIR
  // o orçamento de 45s, não se somar a ele por cima, senão o total passa dos
  // 60s reais da Vercel e a função morre no meio (Task timed out), sem nem
  // chegar a disparar a próxima chamada encadeada — foi exatamente isso que
  // interrompeu a primeira versão desta rota em produção.
  const prazoFinal = Date.now() + ORCAMENTO_MS_PAINEL;

  if (process.env.CRON_SECRET) {
    const auth = req.headers.authorization || '';
    if (auth !== `Bearer ${process.env.CRON_SECRET}`) {
      return res.status(401).json({ erro: 'Não autorizado.' });
    }
  }

  const { cnpj, inicio: dataInicio, fim: dataFim, tipo } = req.query;
  if (!cnpj || !dataInicio || !dataFim || !tipo) {
    return res.status(400).json({ erro: 'Parâmetros obrigatórios: cnpj, inicio, fim, tipo.' });
  }
  if (!painelCacheDisponivel) {
    return res.json({ status: 'ignorado', motivo: 'Supabase não configurado — cache do painel desligado.' });
  }

  try {
    const cache = await lerCache(cnpj, dataInicio, dataFim, tipo);
    // A busca já terminou (ou nunca existiu) nesse meio-tempo — nada a
    // continuar. Não é erro: é só a continuação chegando depois do
    // navegador já ter resolvido sozinho, ou de um reinício/forçar ter
    // trocado a linha debaixo dela.
    if (!cache || cache.status !== 'buscando') {
      return res.json({ status: cache?.status || 'sem_cache' });
    }

    const tentativas = (cache.tentativas_fundo || 0) + 1;
    if (tentativas > MAX_TENTATIVAS_FUNDO) {
      const mensagem = `Continuação em segundo plano excedeu ${MAX_TENTATIVAS_FUNDO} tentativas sem terminar.`;
      console.error(`Continuação em segundo plano do painel: ${mensagem} (${cnpj} ${dataInicio}-${dataFim} ${tipo})`);
      await salvarErroPainel(cnpj, dataInicio, dataFim, tipo, mensagem);
      return res.json({ status: 'erro', motivo: mensagem });
    }
    await marcarProcessamentoEmFundo(cnpj, dataInicio, dataFim, tipo, tentativas);

    const resultado = await processarUmPasso(cnpj, dataInicio, dataFim, tipo, prazoFinal);

    if (resultado.tipo === 'buscando') {
      const proximaUrl = `${req.protocol}://${req.get('host')}${req.baseUrl}/continuar-painel?cnpj=${encodeURIComponent(cnpj)}&inicio=${encodeURIComponent(dataInicio)}&fim=${encodeURIComponent(dataFim)}&tipo=${encodeURIComponent(tipo)}`;
      const headers = process.env.CRON_SECRET ? { Authorization: `Bearer ${process.env.CRON_SECRET}` } : {};
      if (process.env.VERCEL_AUTOMATION_BYPASS_SECRET) headers['x-vercel-protection-bypass'] = process.env.VERCEL_AUTOMATION_BYPASS_SECRET;
      waitUntil(
        fetch(proximaUrl, { headers }).catch((err) => {
          console.error('Falha ao encadear a próxima continuação do painel:', err.message);
        })
      );
    }

    res.json({ status: resultado.tipo, tentativas });
  } catch (err) {
    console.error('Falha na continuação em segundo plano do painel:', err.message);
    try {
      await salvarErroPainel(cnpj, dataInicio, dataFim, tipo, err.message);
    } catch (_) {
      // Já logado acima — não deixa uma falha ao gravar o erro mascarar a
      // falha original.
    }
    res.json({ status: 'erro', erro: err.message });
  }
});
