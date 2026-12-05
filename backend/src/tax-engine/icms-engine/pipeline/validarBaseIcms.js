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
// despesas/IPI por item capturados (o XML original não fica guardado) — pra
// esses, base acima do vProd vira REVISAO_MANUAL, nunca DIVERGENTE: a
// diferença pode ser justamente frete/IPI que o parser antigo não leu.
//
// Só devolve resultado quando há algo a apontar — item com base dentro do
// teto não gera status, pra não marcar como "CORRETO" um item que nenhum
// outro estágio conseguiu conferir.

const TOLERANCIA = 0.01; // arredondamento de centavo

function formatarReais(valor) {
  return `R$ ${valor.toFixed(2).replace('.', ',')}`;
}

export function validarBaseIcmsItem(item, contexto = {}) {
  const base = Number(item.icms?.baseCalculo) || 0;
  const valorProduto = Number(item.valorProduto) || 0;
  if (base <= 0 || valorProduto <= 0) return null;

  const parserComAcrescimos = (contexto.versaoParser ?? 0) >= 3;

  if (!parserComAcrescimos) {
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
