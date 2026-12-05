// Estágio de base de cálculo do ICMS — a base informada no item (vBC) não
// pode passar do valor do item. "Valor do item" aqui é o que a lei manda
// compor a base (LC 87/96, art. 13, §1º; RICMS/SP art. 37):
//
//   vProd + frete + seguro + outras despesas − desconto + IPI
//
// O IPI só integra a base em certas operações (destino a consumidor final/
// uso e consumo) — aqui ele entra sempre como teto máximo, de propósito:
// se a base passa até desse teto mais generoso, a divergência é certa, sem
// risco de acusar erro numa operação em que o IPI de fato integra a base.
// Redução de base (Anexo II) só diminui a base, nunca aumenta — não muda
// nada aqui. ICMS-ST usa outra base (vBCST, com MVA), que não é conferida
// neste estágio.
//
// Documentos cacheados antes do parser v3 não têm frete/seguro/outras
// despesas/desconto/IPI por item (o XML original não fica guardado). Pra
// esses, a conferência usa o total da nota (vNF), que já tem os descontos
// abatidos e os acréscimos somados: se a SOMA das bases dos itens passa do
// valor total da nota, alguma base com certeza não abateu desconto (caso
// real: NFC-e com desconto no item e base igual ao vProd cheio). Exceção:
// notas com CST que admite ICMS desonerado (20/30/40/41/50/70/90), porque o
// vNF pode vir reduzido pelo vICMSDeson — nesse caso não dá pra afirmar.
// Fora isso, base acima do vProd vira só REVISAO_MANUAL (a diferença pode
// ser frete/IPI que o parser antigo não leu).
//
// Só devolve resultado quando há algo a apontar — item com base dentro do
// teto não gera status, pra não marcar como "CORRETO" um item que nenhum
// outro estágio conseguiu conferir.

const TOLERANCIA = 0.01; // arredondamento de centavo
const CST_COM_DESONERACAO = new Set(['20', '30', '40', '41', '50', '70', '90']);

/**
 * Totais da nota pra conferência da base em documentos sem desconto/
 * acréscimos por item. Calculado uma vez por documento (conferirIcms.js).
 */
export function resumoBaseIcmsDocumento(doc) {
  const itens = doc?.itens || [];
  let somaBase = 0;
  let itensComBase = 0;
  let temCstDesoneracao = false;
  for (const item of itens) {
    const base = Number(item.icms?.baseCalculo) || 0;
    if (base > 0) {
      somaBase += base;
      itensComBase += 1;
    }
    const cst = item.icms?.cst;
    if (cst !== undefined && cst !== null && cst !== '' && CST_COM_DESONERACAO.has(String(cst).padStart(2, '0'))) temCstDesoneracao = true;
  }
  return { somaBase, itensComBase, temCstDesoneracao, valorTotalNota: Number(doc?.valorTotal) || 0 };
}

function divergenciaPeloTotalDaNota(base, resumo) {
  if (!resumo || resumo.temCstDesoneracao || resumo.valorTotalNota <= 0) return null;
  // Margem de 1 centavo por item com base: cada base é arredondada à parte.
  const margem = TOLERANCIA * resumo.itensComBase + TOLERANCIA;
  if (resumo.somaBase <= resumo.valorTotalNota + margem) return null;
  const excesso = resumo.somaBase - resumo.valorTotalNota;
  const somenteEsteItem = resumo.itensComBase === 1;
  return {
    status: 'DIVERGENTE',
    divergencias: [
      {
        campo: 'Base de cálculo ICMS',
        informado: formatarReais(base),
        esperado: somenteEsteItem
          ? `no máximo ${formatarReais(base - excesso)}`
          : `soma das bases no máximo ${formatarReais(resumo.valorTotalNota)} (valor da nota)`,
        mensagem: somenteEsteItem
          ? `Base de cálculo do ICMS (${formatarReais(base)}) maior que o valor do item — o valor total da nota (${formatarReais(resumo.valorTotalNota)}) mostra pelo menos ${formatarReais(excesso)} de desconto não abatido da base.`
          : `Soma das bases de ICMS da nota (${formatarReais(resumo.somaBase)}) maior que o valor total da nota (${formatarReais(resumo.valorTotalNota)}) — pelo menos ${formatarReais(excesso)} de desconto não abatido da base em algum item com ICMS.`,
        baseLegal: 'LC 87/96, art. 13, §1º, II, "a" (desconto incondicional não integra a base); RICMS/SP art. 37',
      },
    ],
    pendencias: [],
  };
}

function formatarReais(valor) {
  return `R$ ${valor.toFixed(2).replace('.', ',')}`;
}

export function validarBaseIcmsItem(item, contexto = {}) {
  const base = Number(item.icms?.baseCalculo) || 0;
  const valorProduto = Number(item.valorProduto) || 0;
  if (base <= 0 || valorProduto <= 0) return null;

  const parserComAcrescimos = (contexto.versaoParser ?? 0) >= 3;

  if (!parserComAcrescimos) {
    const pelaNota = divergenciaPeloTotalDaNota(base, contexto.baseIcmsDocumento);
    if (pelaNota) return pelaNota;
    if (base <= valorProduto + TOLERANCIA) return null;
    return {
      status: 'REVISAO_MANUAL',
      divergencias: [],
      pendencias: [
        `Base de cálculo do ICMS (${formatarReais(base)}) maior que o valor do produto (${formatarReais(valorProduto)}) — documento lido por uma versão antiga do sistema, sem frete/seguro/outras despesas/IPI do item; a diferença pode ser um desses acréscimos. Conferir no XML.`,
      ],
    };
  }

  const frete = Number(item.valorFrete) || 0;
  const seguro = Number(item.valorSeguro) || 0;
  const outras = Number(item.valorOutrasDespesas) || 0;
  const desconto = Number(item.valorDesconto) || 0;
  const ipi = Number(item.valorIpi) || 0;
  const valorItem = valorProduto + frete + seguro + outras - desconto + ipi;

  if (base <= valorItem + TOLERANCIA) return null;

  const composicao = [`produto ${formatarReais(valorProduto)}`];
  if (frete) composicao.push(`frete ${formatarReais(frete)}`);
  if (seguro) composicao.push(`seguro ${formatarReais(seguro)}`);
  if (outras) composicao.push(`outras despesas ${formatarReais(outras)}`);
  if (desconto) composicao.push(`menos desconto ${formatarReais(desconto)}`);
  if (ipi) composicao.push(`IPI ${formatarReais(ipi)}`);

  return {
    status: 'DIVERGENTE',
    valorItem,
    divergencias: [
      {
        campo: 'Base de cálculo ICMS',
        informado: formatarReais(base),
        esperado: `no máximo ${formatarReais(valorItem)}`,
        mensagem: `Base de cálculo do ICMS (${formatarReais(base)}) maior que o valor do item (${formatarReais(valorItem)}: ${composicao.join(', ')}) — diferença de ${formatarReais(base - valorItem)}.`,
        baseLegal: 'LC 87/96, art. 13, §1º; RICMS/SP art. 37',
      },
    ],
    pendencias: [],
  };
}
